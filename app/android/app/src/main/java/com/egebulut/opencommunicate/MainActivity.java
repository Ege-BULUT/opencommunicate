package com.egebulut.opencommunicate;

import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    /** The app's page exists (open, or in the background): it notifies for its open chat itself, see MessageCheck. */
    static volatile boolean alive;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TranscriberPlugin.class); // voice messages' text (the app's own plugin)
        registerPlugin(ClipboardImagePlugin.class); // pasting a copied image
        registerPlugin(FilesPlugin.class); // received files: "Open with" and Downloads
        super.onCreate(savedInstanceState);
        // A web page sent as a file runs in a frame. Capacitor would hand any address it goes to by itself (tel:,
        // whatsapp:) to the phone; its links come as messages after a tap instead (PageFrame in files.tsx).
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = String.valueOf(request.getUrl().getScheme());
                if (!request.isForMainFrame()) return !scheme.matches("blob|data|about");
                return super.shouldOverrideUrlLoading(view, request);
            }
        });
        alive = true;
        MessageCheck.schedule(this);
    }

    @Override
    public void onDestroy() {
        alive = false;
        super.onDestroy();
    }
}
