package io.instally.reactnative;

import android.os.Handler;
import android.os.Looper;
import androidx.annotation.NonNull;
import java.util.UUID;

import com.android.installreferrer.api.InstallReferrerClient;
import com.android.installreferrer.api.InstallReferrerStateListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.bridge.Arguments;

import java.util.concurrent.atomic.AtomicBoolean;

public class InstallyInstallReferrerModule extends ReactContextBaseJavaModule {
    private final ReactApplicationContext reactContext;

    InstallyInstallReferrerModule(ReactApplicationContext reactContext) {
        super(reactContext);
        this.reactContext = reactContext;
    }

    @NonNull
    @Override
    public String getName() {
        return "InstallyInstallReferrer";
    }

    @ReactMethod
    public void getInstallReferrer(Promise promise) {
        InstallReferrerClient client = InstallReferrerClient.newBuilder(reactContext).build();
        AtomicBoolean settled = new AtomicBoolean(false);

        Handler handler = new Handler(Looper.getMainLooper());
        Runnable timeout = () -> {
            if (settled.compareAndSet(false, true)) {
                client.endConnection();
                promise.reject("INSTALLY_REFERRER_TIMEOUT", "Play referrer service timed out");
            }
        };
        handler.postDelayed(timeout, 3000);
        try {
            client.startConnection(new InstallReferrerStateListener() {
                @Override
                public void onInstallReferrerSetupFinished(int responseCode) {
                    if (settled.get()) return;
                    // Play calls this listener on the main thread. Read the Play service off it.
                    new Thread(() -> {
                        WritableMap result = Arguments.createMap();
                        Exception failure = null;
                        try {
                            result.putInt("responseCode", responseCode);
                            if (responseCode == InstallReferrerClient.InstallReferrerResponse.OK) {
                                result.putString("installReferrer", client.getInstallReferrer().getInstallReferrer());
                                result.putString("requestId", UUID.randomUUID().toString());
                            }
                        } catch (Exception error) {
                            failure = error;
                        }
                        if (!settled.compareAndSet(false, true)) return;
                        handler.removeCallbacks(timeout);
                        try {
                            if (failure == null) promise.resolve(result);
                            else promise.reject("INSTALLY_REFERRER_READ_FAILED", failure);
                        } finally {
                            client.endConnection();
                        }
                    }, "InstallyPlayReferrer").start();
                }

                @Override
                public void onInstallReferrerServiceDisconnected() {
                    if (!settled.compareAndSet(false, true)) {
                        return;
                    }

                    WritableMap result = Arguments.createMap();
                    result.putNull("installReferrer");
                    handler.removeCallbacks(timeout);
                    client.endConnection();
                    result.putString("error", "Install referrer service disconnected");
                    promise.resolve(result);
                }
            });
        } catch (RuntimeException error) {
            handler.removeCallbacks(timeout);
            if (settled.compareAndSet(false, true)) promise.reject("INSTALLY_REFERRER_CONNECTION", error);
        }
    }
}
