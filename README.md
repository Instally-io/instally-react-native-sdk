# Instally React Native SDK

Track installs from Google Play links. This local development build requires React Native 0.72+, React 18+, and a compatible AsyncStorage peer (1.19+). Place the reviewed checkout beside your app, then run:

```sh
(cd ../instally-react-native-sdk && npm install && npm pack)
npm install ../instally-react-native-sdk/instally-react-native-2.0.0-dev.0.tgz @react-native-async-storage/async-storage@^1.19.0
```

Rebuild the Android host for Play referrer support. Install iOS pods for AsyncStorage.

```ts
import { instally } from 'instally-react-native';
instally.configure({ appId: 'YOUR_APP_ID', apiKey: 'YOUR_API_KEY' });
void instally.trackInstall();
```

Android sends the click ID supplied by Google Play, app ID, platform and an app-scoped request UUID. A missing bridge or temporary Play or HTTP failure leaves the request retryable. Test real Android matches using a Play internal test installation. iOS returns unsupported_platform locally.

```ts
const user = await instally.setUserId(providerCustomerId);
const purchase = await instally.trackPurchase({ productId, revenue, currency, transactionId });
```

Both methods return delivered, queued, unavailable or rejected. Delivered means the API acknowledged the event. Queued events persist across launches until delivery or a terminal install result. Unavailable means this install cannot link events. Rejected indicates invalid input, a full queue or storage failure. Call trackInstall on subsequent launches to retry pending events. Use the store transaction ID for safe retries across calls.
