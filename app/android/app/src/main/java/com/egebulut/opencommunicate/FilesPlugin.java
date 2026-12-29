package com.egebulut.opencommunicate;

import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** A received file, already written to the app's cache by the page: opened in another app, or kept in Downloads. */
@CapacitorPlugin(name = "Files")
public class FilesPlugin extends Plugin {
    /** The file named by the call's "uri" (file://…): only from the app's cache, where the page writes them. */
    private File file(PluginCall call) throws IOException {
        File f = new File(String.valueOf(Uri.parse(call.getString("uri", "")).getPath())).getCanonicalFile();
        if (!f.getPath().startsWith(getContext().getCacheDir().getCanonicalPath() + File.separator) || !f.isFile()) throw new IOException("No such file");
        return f;
    }

    private String typeOf(PluginCall call, File f) {
        String type = call.getString("type", "");
        if (type != null && !type.isEmpty()) return type;
        String name = f.getName();
        type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(name.lastIndexOf('.') + 1).toLowerCase(java.util.Locale.ROOT));
        return type == null ? "*/*" : type; // unknown: every app that opens files
    }

    /** Android's "Open with": the apps that open this type of file (a browser for a page, a reader for a PDF). */
    @PluginMethod
    public void open(PluginCall call) {
        try {
            File f = file(call);
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, typeOf(call, f)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(Intent.createChooser(view, f.getName()));
            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage(), e);
        }
    }

    /** Into the phone's Downloads. "saved" is false where that needs a permission (before Android 10): the page shares it then. */
    @PluginMethod
    public void save(PluginCall call) {
        JSObject out = new JSObject().put("saved", Build.VERSION.SDK_INT >= 29);
        if (Build.VERSION.SDK_INT < 29) { call.resolve(out); return; }
        Uri to = null;
        try {
            File f = file(call);
            String type = typeOf(call, f);
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, f.getName());
            v.put(MediaStore.MediaColumns.MIME_TYPE, type.equals("*/*") ? "application/octet-stream" : type);
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);
            to = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (to == null) throw new IOException("Downloads can't be written");
            try (InputStream in = new FileInputStream(f); OutputStream o = getContext().getContentResolver().openOutputStream(to)) {
                byte[] part = new byte[1 << 16];
                for (int n; (n = in.read(part)) > 0; ) o.write(part, 0, n);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContext().getContentResolver().update(to, done, null, null);
            call.resolve(out);
        } catch (Exception e) {
            if (to != null) getContext().getContentResolver().delete(to, null, null); // no half file stays behind
            call.reject(e.getMessage(), e);
        }
    }
}
