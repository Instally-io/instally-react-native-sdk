import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';
import { instally } from '../index';

const referrer = jest.fn();
const requestId = '3a6b18bb-a52a-4b2d-9ec5-b6340475827b';
const response = (json: object) => ({ ok: true, json: async () => json });
const matched = response({
  matched: true,
  method: 'referrer',
  click_id: 'abc',
  attribution_id: 'install',
});
const fetchMock = jest.fn();
const options = {
  appId: 'app',
  apiKey: 'key',
  apiBase: 'https://test.invalid',
};
function play(raw = 'utm_source=private&in_click_id=abc') {
  referrer.mockResolvedValue({
    responseCode: 0,
    requestId,
    installReferrer: raw,
  });
}
beforeEach(async () => {
  jest.clearAllMocks();
  fetchMock.mockReset();
  referrer.mockReset();
  // Keep the actual in-memory storage implementation.
  (Platform as { OS: string }).OS = 'android';
  NativeModules.InstallyInstallReferrer = { getInstallReferrer: referrer };
  global.fetch = fetchMock;
  instally.configure(options);
  await instally.resetForTesting();
  play();
});

test('iOS ignores legacy matches and never submits events', async () => {
  (Platform as { OS: string }).OS = 'ios';
  await AsyncStorage.setItem('instally_attribution_id', 'legacy');
  expect((await instally.trackInstall()).method).toBe('unsupported_platform');
  expect(await instally.setUserId('user')).toBe('unavailable');
  expect(referrer).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('Play disconnect and missing native module remain retryable', async () => {
  delete NativeModules.InstallyInstallReferrer;
  expect((await instally.trackInstall()).method).toBe('bridge_unavailable');
  NativeModules.InstallyInstallReferrer = { getInstallReferrer: referrer };
  referrer.mockResolvedValueOnce({ responseCode: -1 });
  expect((await instally.trackInstall()).method).toBe('referrer_deferred');
  fetchMock.mockResolvedValueOnce(matched);
  expect((await instally.trackInstall()).matched).toBe(true);
});

test('organic Play install is terminal and clears pending records', async () => {
  play('utm_source=organic');
  expect(await instally.setUserId('early')).toBe('queued');
  expect((await instally.trackInstall()).method).toBe('no_referrer');
  expect((await instally.trackInstall()).method).toBe('cached');
  expect(await instally.setUserId('later')).toBe('unavailable');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('rejects fallback and retries identical minimal request after lost response', async () => {
  play('in_click_id%3Dabc%26utm_source%3Dprivate');
  fetchMock
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(
      response({
        matched: true,
        method: 'fingerprint',
        attribution_id: 'bad',
        click_id: 'abc',
      }),
    )
    .mockResolvedValueOnce(matched);
  expect((await instally.trackInstall()).method).toBe('deferred');
  expect((await instally.trackInstall()).method).toBe('invalid_response');
  delete NativeModules.InstallyInstallReferrer;
  expect((await instally.trackInstall()).matched).toBe(true);
  for (const [url, opts] of fetchMock.mock.calls) {
    expect(url).toBe(options.apiBase + '/v1/attribution');
    expect(JSON.parse(opts.body)).toEqual({
      app_id: 'app',
      platform: 'android',
      in_click_id: 'abc',
      install_request_id: requestId,
    });
  }
  expect(instally.attributionId).toBe('install');
});

test('concurrent early events survive reconfiguration and lost purchase receipt', async () => {
  const purchase = { productId: 'p', revenue: 4, transactionId: 'txn' };
  expect(
    await Promise.all([
      instally.trackPurchase(purchase),
      instally.setUserId('u'),
    ]),
  ).toEqual(['queued', 'queued']);
  fetchMock
    .mockResolvedValueOnce(matched)
    .mockRejectedValueOnce(new Error('offline'));
  await instally.trackInstall();
  instally.configure({ ...options, appId: 'other' });
  instally.configure(options);
  fetchMock
    .mockResolvedValueOnce(response({ status: 'duplicate' }))
    .mockResolvedValueOnce(response({ success: true }));
  await instally.trackInstall();
  expect(fetchMock.mock.calls.map(([url]) => url.split('/').pop())).toEqual([
    'attribution',
    'purchases',
    'purchases',
    'user-id',
  ]);
  expect(fetchMock.mock.calls[1][1].body).toEqual(
    fetchMock.mock.calls[2][1].body,
  );
  await instally.trackInstall();
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
test('reports confirmed, invalid, queued, and rejected delivery', async () => {
  fetchMock.mockResolvedValueOnce(matched);
  await instally.trackInstall();
  expect(await instally.trackPurchase({ productId: '', revenue: 5 })).toBe(
    'rejected',
  );
  fetchMock.mockResolvedValueOnce({ ok: false, status: 400 });
  expect(await instally.setUserId('bad')).toBe('rejected');
  fetchMock.mockResolvedValueOnce(response({ success: true }));
  expect(await instally.setUserId('ok')).toBe('delivered');
  fetchMock.mockResolvedValueOnce(response({}));
  expect(await instally.setUserId('retry')).toBe('queued');
});
test('hanging Play bridge has a deadline', async () => {
  jest.useFakeTimers();
  try {
    referrer.mockReturnValueOnce(new Promise(() => {}));
    const result = instally.trackInstall();
    await jest.advanceTimersByTimeAsync(3500);
    expect((await result).method).toBe('deferred');
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test('ambiguous Play referrers are never sent', async () => {
  play('in_click_id=abc&instally_click_id=def');
  expect((await instally.trackInstall()).method).toBe('no_referrer');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a hanging HTTP response body leaves the install retryable', async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => new Promise(() => {}),
    });
    const pending = instally.trackInstall();
    await jest.advanceTimersByTimeAsync(10000);
    expect((await pending).method).toBe('deferred');
    fetchMock.mockResolvedValueOnce(matched);
    expect((await instally.trackInstall()).matched).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});
