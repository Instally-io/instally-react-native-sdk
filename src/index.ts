import { Platform, NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

export interface AttributionResult {
  matched: boolean;
  attributionId: string | null;
  confidence: number;
  method: string;
  clickId: string | null;
}

export interface ConfigureOptions {
  appId: string;
  apiKey: string;
  apiBase?: string;
}

export interface TrackPurchaseOptions {
  productId: string;
  revenue: number;
  currency?: string;
  transactionId?: string;
}

export type DeliveryStatus =
  | 'delivered'
  | 'queued'
  | 'unavailable'
  | 'rejected';
class InvalidEvent extends Error {}
type Fields = Record<string, string | number>;
type Event = { endpoint: string; fields: Fields };

function unmatched(method: string): AttributionResult {
  return {
    matched: false,
    attributionId: null,
    clickId: null,
    confidence: 0,
    method,
  };
}

async function deadline<T>(
  task: Promise<T>,
  ms: number,
  cancel?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          cancel?.();
          reject(new Error('Timed out'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function clickFrom(referrer: string): string | undefined {
  const params = referrer.includes('=')
    ? referrer
    : decodeURIComponent(referrer);
  const ids: string[] = [];
  for (const pair of params.split('&')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    const key = decodeURIComponent(pair.slice(0, index));
    if (key === 'in_click_id' || key === 'instally_click_id') {
      ids.push(decodeURIComponent(pair.slice(index + 1)));
    }
  }
  return ids.length === 1 && /^[a-zA-Z0-9_-]{1,128}$/.test(ids[0])
    ? ids[0]
    : undefined;
}

class Client {
  result: AttributionResult | null = null;
  private static tail = Promise.resolve();
  constructor(readonly options: ConfigureOptions) {}

  private key(name: string) {
    return `instally.play.v1.${this.options.appId}.${name}`;
  }

  serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = Client.tail.then(work);
    Client.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async reset() {
    await Promise.all(
      ['install', 'queue', 'request'].map((k) =>
        AsyncStorage.removeItem(this.key(k)),
      ),
    );
    this.result = null;
  }

  private async post(path: string, fields: Fields) {
    const abort = new AbortController();
    return deadline(
      (async () => {
        const response = await fetch(
          (this.options.apiBase ??
            'https://us-central1-instally-5f6fd.cloudfunctions.net/api') + path,
          {
            method: 'POST',
            signal: abort.signal,
            headers: {
              'Content-Type': 'application/json',
              'X-App-ID': this.options.appId,
              'X-API-Key': this.options.apiKey,
            },
            body: JSON.stringify({ app_id: this.options.appId, ...fields }),
          },
        );
        if ([400, 422].includes(response.status)) throw new InvalidEvent();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })(),
      10000,
      () => abort.abort(),
    );
  }

  private async cached(): Promise<AttributionResult | null> {
    const saved = await AsyncStorage.getItem(this.key('install'));
    return saved ? JSON.parse(saved) : null;
  }

  async install(): Promise<AttributionResult> {
    if (Platform.OS !== 'android') return unmatched('unsupported_platform');
    try {
      const cached = await this.cached();
      if (cached) {
        this.result = cached;
        await this.flush(cached);
        return { ...cached, method: 'cached' };
      }
      const pending = await AsyncStorage.getItem(this.key('request'));
      let request: { in_click_id: string; install_request_id: string } | null =
        pending ? JSON.parse(pending) : null;
      if (!request) {
        const bridge = NativeModules.InstallyInstallReferrer;
        if (!bridge) return unmatched('bridge_unavailable');
        const play = await deadline<{
          responseCode: number;
          installReferrer?: string;
          requestId: string;
        }>(bridge.getInstallReferrer(), 3500);
        if (play.responseCode !== 0) return unmatched('referrer_deferred');
        const click = clickFrom(play.installReferrer ?? '');
        if (click) {
          if (!play.requestId) return unmatched('bridge_unavailable');
          request = { in_click_id: click, install_request_id: play.requestId };
          await AsyncStorage.setItem(
            this.key('request'),
            JSON.stringify(request),
          );
        }
      }
      let result = unmatched('no_referrer');
      if (request) {
        const click = request.in_click_id;
        const json = await this.post('/v1/attribution', {
          platform: 'android',
          ...request,
        });
        if (
          json.matched === true &&
          json.method === 'referrer' &&
          json.click_id === click &&
          typeof json.attribution_id === 'string' &&
          json.attribution_id.length > 0
        ) {
          result = {
            matched: true,
            attributionId: json.attribution_id,
            method: 'referrer',
            clickId: click,
            confidence: 1,
          };
        } else if (
          json.matched === false &&
          json.method === 'no_match' &&
          json.attribution_id === null &&
          json.click_id === null
        ) {
          result = unmatched(json.method);
        } else return unmatched('invalid_response');
      }
      await AsyncStorage.setItem(this.key('install'), JSON.stringify(result));
      this.result = result;
      await this.flush(result);
      return result;
    } catch {
      return unmatched('deferred');
    }
  }

  private async queue(): Promise<Event[]> {
    return JSON.parse((await AsyncStorage.getItem(this.key('queue'))) ?? '[]');
  }

  private async flush(
    install: AttributionResult,
    target?: Event,
  ): Promise<DeliveryStatus> {
    if (!install.attributionId) {
      await AsyncStorage.removeItem(this.key('queue'));
      return 'unavailable';
    }
    const events = await this.queue();
    for (const event of events.slice(0, 3)) {
      try {
        const json = await this.post(event.endpoint, {
          ...event.fields,
          attribution_id: install.attributionId,
        });
        if (json.status === 'ignored') throw new InvalidEvent();
        if (
          !(event.endpoint === '/v1/user-id'
            ? json.success === true
            : ['ok', 'duplicate'].includes(json.status))
        )
          break;
      } catch (error) {
        if (!(error instanceof InvalidEvent)) break;
        events.shift();
        await AsyncStorage.setItem(this.key('queue'), JSON.stringify(events));
        if (target && JSON.stringify(event) === JSON.stringify(target))
          return 'rejected';
        continue;
      }
      events.shift();
      await AsyncStorage.setItem(this.key('queue'), JSON.stringify(events));
      if (
        target &&
        event.endpoint === target.endpoint &&
        JSON.stringify(event.fields) === JSON.stringify(target.fields)
      )
        return 'delivered';
    }
    return 'queued';
  }

  async enqueue(event: Event): Promise<DeliveryStatus> {
    if (Platform.OS !== 'android') return 'unavailable';
    const install = await this.cached();
    if (install && !install.matched) return 'unavailable';
    const events = await this.queue();
    if (events.length >= 100) {
      if (install) await this.flush(install);
      if ((await this.queue()).length >= 100) return 'rejected';
      return this.enqueue(event);
    }
    if (
      !events.some(
        (e) =>
          e.endpoint === event.endpoint &&
          JSON.stringify(e.fields) === JSON.stringify(event.fields),
      )
    ) {
      events.push(event);
      await AsyncStorage.setItem(this.key('queue'), JSON.stringify(events));
    }
    return install ? this.flush(install, event) : 'queued';
  }
}

class Instally {
  private client?: Client;
  configure(options: ConfigureOptions) {
    if (
      this.client &&
      JSON.stringify(this.client.options) === JSON.stringify(options)
    )
      return;
    this.client = new Client({ ...options });
  }
  get isAttributed() {
    return this.client?.result?.matched ?? false;
  }
  get attributionId() {
    return this.client?.result?.attributionId ?? null;
  }
  async resetForTesting() {
    const client = this.client;
    if (client) await client.serialize(() => client.reset());
    const keys = [
      'instally_install_tracked',
      'instally_matched',
      'instally_attribution_id',
    ];
    if (!client) {
      const all = await AsyncStorage.getAllKeys();
      keys.push(...all.filter((key) => key.startsWith('instally.play.v1.')));
    }
    await Promise.all(keys.map((key) => AsyncStorage.removeItem(key)));
  }
  async trackInstall() {
    const client = this.client;
    return client
      ? client.serialize(() => client.install())
      : unmatched('error');
  }
  async trackPurchase(options: TrackPurchaseOptions): Promise<DeliveryStatus> {
    if (
      !options.productId ||
      !Number.isFinite(options.revenue) ||
      options.revenue < 0
    )
      return 'rejected';
    return this.send({
      endpoint: '/v1/purchases',
      fields: {
        product_id: options.productId,
        revenue: options.revenue,
        currency: options.currency ?? 'USD',
        transaction_id:
          options.transactionId ||
          `local-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
    });
  }
  async setUserId(userId: string): Promise<DeliveryStatus> {
    return userId.trim()
      ? this.send({ endpoint: '/v1/user-id', fields: { user_id: userId } })
      : 'rejected';
  }
  private async send(event: Event): Promise<DeliveryStatus> {
    const client = this.client;
    if (!client) return 'rejected';
    try {
      return await client.serialize(() => client.enqueue(event));
    } catch {
      return 'rejected';
    }
  }
}
export const instally = new Instally();
export default instally;
