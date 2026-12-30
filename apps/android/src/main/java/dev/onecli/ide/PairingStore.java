package dev.onecli.ide;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

/** One paired desktop. Neither the token nor the certificate pin enters WebView storage. */
final class PairingStore {
    private static final String ALIAS = "one-ide-pairing";
    private static PairingStore instance;
    private final SharedPreferences preferences;

    // Serialize updates even when an old activity is finishing a request.
    static synchronized PairingStore get(Context context) {
        if (instance == null) instance = new PairingStore(context.getApplicationContext());
        return instance;
    }

    private PairingStore(Context context) {
        preferences = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE);
    }

    // This is also the complete record kept after revocation.
    static JSONObject details(JSONObject saved) throws JSONException {
        return new JSONObject().put("address", saved.getString("address"))
                .put("pairingRef", saved.opt("pairingRef"))
                .put("revoked", saved.optBoolean("revoked"));
    }

    synchronized void revoke(Desktop source) throws Exception {
        JSONObject saved = load();
        if (saved == null || !source.matches(saved)) return;
        save(details(saved).put("revoked", true));
    }

    synchronized JSONObject load() throws Exception {
        String sealed = preferences.getString("data", null);
        if (sealed == null) return null;
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        byte[] iv = Base64.decode(preferences.getString("iv", ""), Base64.NO_WRAP);
        cipher.init(Cipher.DECRYPT_MODE, store.getKey(ALIAS, null), new GCMParameterSpec(128, iv));
        byte[] data = cipher.doFinal(Base64.decode(sealed, Base64.NO_WRAP));
        return new JSONObject(new String(data, UTF_8));
    }

    synchronized void save(JSONObject desktop) throws GeneralSecurityException, IOException {
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        SecretKey key = generator.generateKey();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] data = cipher.doFinal(desktop.toString().getBytes(UTF_8));
        if (!preferences.edit()
                .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString("data", Base64.encodeToString(data, Base64.NO_WRAP)).commit()) {
            throw new IOException();
        }
    }

    synchronized void forget() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        store.deleteEntry(ALIAS);
        if (!preferences.edit().clear().commit()) throw new IOException();
    }
}
