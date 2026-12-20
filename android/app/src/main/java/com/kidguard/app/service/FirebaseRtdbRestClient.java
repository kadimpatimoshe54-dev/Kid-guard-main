package com.kidguard.app.service;

import android.util.Base64;
import android.util.Log;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

final class FirebaseRtdbRestClient {
    private static final String TAG = "KidGuardNativeRTDB";
    private static final String TRUSTED_DATABASE_URL =
            "https://kidguard-3b499-default-rtdb.asia-southeast1.firebasedatabase.app";
    private static final int MAX_ATTEMPTS = 3;
    private static final long INITIAL_RETRY_DELAY_MS = 500;
    private static final int CONNECTION_TIMEOUT_MS = 12_000;
    private static final int READ_TIMEOUT_MS = 12_000;
    private final String apiKey;
    private final String databaseUrl;
    private final String expectedUid;
    private final int maxAttempts;
    private final int connectionTimeoutMs;
    private final int readTimeoutMs;
    private volatile String refreshToken;
    private volatile String idToken;
    private volatile long idTokenExpiresAt;

    FirebaseRtdbRestClient(String apiKey, String databaseUrl, String refreshToken, String expectedUid) {
        this(
                apiKey,
                databaseUrl,
                refreshToken,
                expectedUid,
                MAX_ATTEMPTS,
                CONNECTION_TIMEOUT_MS,
                READ_TIMEOUT_MS
        );
    }

    FirebaseRtdbRestClient(
            String apiKey,
            String databaseUrl,
            String refreshToken,
            String expectedUid,
            int maxAttempts,
            int connectionTimeoutMs,
            int readTimeoutMs
    ) {
        if (apiKey == null || apiKey.trim().isEmpty() ||
                refreshToken == null || refreshToken.trim().isEmpty() ||
                expectedUid == null || !expectedUid.matches("[A-Za-z0-9_-]{1,128}")) {
            throw new IllegalArgumentException("Authenticated Email & Password credentials are required.");
        }
        if (maxAttempts < 1 || connectionTimeoutMs < 1 || readTimeoutMs < 1) {
            throw new IllegalArgumentException("Firebase request limits must be positive.");
        }
        this.apiKey = apiKey;
        String normalizedUrl = databaseUrl.replaceAll("/+$", "");
        if (!TRUSTED_DATABASE_URL.equals(normalizedUrl)) {
            throw new IllegalArgumentException("Native streaming is restricted to the configured Firebase database.");
        }
        this.databaseUrl = normalizedUrl;
        this.refreshToken = refreshToken;
        this.expectedUid = expectedUid;
        this.maxAttempts = maxAttempts;
        this.connectionTimeoutMs = connectionTimeoutMs;
        this.readTimeoutMs = readTimeoutMs;
    }

    synchronized void clearCredentials() {
        refreshToken = "";
        idToken = null;
        idTokenExpiresAt = 0;
    }

    synchronized String getRefreshToken() {
        return refreshToken;
    }

    synchronized JSONObject get(String path) throws IOException {
        String response = request("GET", path, null);
        if (response == null || "null".equals(response)) return null;
        try {
            return new JSONObject(response);
        } catch (Exception error) {
            throw new IOException("Realtime Database returned invalid JSON.", error);
        }
    }

    synchronized void patch(String path, JSONObject data) throws IOException {
        request("PATCH", path, data.toString());
    }

    synchronized void put(String path, JSONObject data) throws IOException {
        request("PUT", path, data.toString());
    }

    synchronized void post(String path, JSONObject data) throws IOException {
        request("POST", path, data.toString());
    }

    private String request(String method, String path, String body) throws IOException {
        String cleanPath = path.replaceAll("^/+", "");
        boolean refreshedAfterUnauthorized = false;
        for (int attempt = 0; attempt < maxAttempts; attempt++) {
            String token = getIdToken();
            try {
                URL url = new URL(databaseUrl + "/" + cleanPath + ".json?auth=" + encode(token));
                return executeRequest(method, url, body);
            } catch (HttpStatusException error) {
                if (error.statusCode == 401 && !refreshedAfterUnauthorized) {
                    idToken = null;
                    idTokenExpiresAt = 0;
                    refreshedAfterUnauthorized = true;
                } else if (isRetryable(error.statusCode) && attempt < maxAttempts - 1) {
                    waitBeforeRetry(attempt);
                } else {
                    Log.e(TAG, "Realtime Database request failed with HTTP " + error.statusCode + ".");
                    throw error;
                }
            } catch (IOException error) {
                if (attempt == maxAttempts - 1) throw error;
                waitBeforeRetry(attempt);
            }
        }
        throw new IOException("Realtime Database request failed after retries.");
    }

    private String executeRequest(String method, URL url, String body) throws IOException {
        return executeRequest(method, url, body, "application/json; charset=utf-8");
    }

    private String executeRequest(String method, URL url, String body, String contentType)
            throws IOException {
        return executeRequest(
                method,
                url,
                body,
                contentType,
                connectionTimeoutMs,
                readTimeoutMs
        );
    }

    private String executeRequest(
            String method,
            URL url,
            String body,
            String contentType,
            int connectTimeoutMs,
            int readTimeoutMs
    ) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setConnectTimeout(connectTimeoutMs);
            connection.setReadTimeout(readTimeoutMs);
            connection.setRequestProperty("Accept", "application/json");
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", contentType);
                try (BufferedWriter writer = new BufferedWriter(
                        new OutputStreamWriter(connection.getOutputStream(), StandardCharsets.UTF_8))) {
                    writer.write(body);
                }
            }

            int status = connection.getResponseCode();
            InputStream input = status >= 200 && status < 300
                    ? connection.getInputStream()
                    : connection.getErrorStream();
            String response = readFully(input);
            if (status < 200 || status >= 300) {
                throw new HttpStatusException(status, response);
            }
            return response;
        } finally {
            connection.disconnect();
        }
    }

    private synchronized String getIdToken() throws IOException {
        if (idToken != null && System.currentTimeMillis() < idTokenExpiresAt - 60_000) {
            return idToken;
        }

        String body = "grant_type=refresh_token&refresh_token=" + encode(refreshToken);
        String response = null;
        URL url = new URL("https://securetoken.googleapis.com/v1/token?key=" + encode(apiKey));
        for (int attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                response = executeRequest(
                        "POST",
                        url,
                        body,
                        "application/x-www-form-urlencoded"
                );
                break;
            } catch (HttpStatusException error) {
                if (isRetryable(error.statusCode) && attempt < maxAttempts - 1) {
                    waitBeforeRetry(attempt);
                } else {
                    Log.e(TAG, "Firebase token refresh failed with HTTP " + error.statusCode + ".");
                    throw error;
                }
            } catch (IOException error) {
                if (attempt == maxAttempts - 1) throw error;
                waitBeforeRetry(attempt);
            }
        }
        if (response == null) throw new IOException("Firebase token refresh failed after retries.");

        try {
            JSONObject tokens = new JSONObject(response);
            if (!expectedUid.equals(tokens.getString("user_id"))) {
                throw new IOException("Firebase native stream user does not match the device owner.");
            }
            String refreshedIdToken = tokens.getString("id_token");
            if (!isEmailPasswordToken(refreshedIdToken, expectedUid)) {
                throw new IOException("Native streaming requires an Email & Password Firebase session.");
            }
            idToken = refreshedIdToken;
            refreshToken = tokens.optString("refresh_token", refreshToken);
            long expiresIn = Long.parseLong(tokens.getString("expires_in"));
            idTokenExpiresAt = System.currentTimeMillis() + expiresIn * 1000;
            return idToken;
        } catch (Exception error) {
            throw new IOException("Firebase token refresh returned an invalid response.", error);
        }
    }

    private static boolean isEmailPasswordToken(String token, String uid) {
        try {
            String[] parts = token.split("\\.");
            if (parts.length != 3) return false;
            byte[] payload = Base64.decode(
                    parts[1],
                    Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING
            );
            JSONObject claims = new JSONObject(new String(payload, StandardCharsets.UTF_8));
            JSONObject firebase = claims.optJSONObject("firebase");
            return uid.equals(claims.optString("sub")) &&
                    !claims.optString("email").isEmpty() &&
                    firebase != null &&
                    "password".equals(firebase.optString("sign_in_provider"));
        } catch (Exception error) {
            return false;
        }
    }

    private static boolean isRetryable(int statusCode) {
        return statusCode == 408 || statusCode == 429 || statusCode >= 500;
    }

    static boolean isTransientFailure(IOException error) {
        return !(error instanceof HttpStatusException) ||
                isRetryable(((HttpStatusException) error).statusCode);
    }

    private static void waitBeforeRetry(int attempt) throws IOException {
        try {
            Thread.sleep(INITIAL_RETRY_DELAY_MS << attempt);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IOException("Realtime Database retry was interrupted.", error);
        }
    }

    private static final class HttpStatusException extends IOException {
        final int statusCode;
        final String responseBody;

        HttpStatusException(int statusCode, String responseBody) {
            super("Firebase request failed with HTTP " + statusCode +
                    (responseBody == null || responseBody.isEmpty() ? "." : ": " + responseBody));
            this.statusCode = statusCode;
            this.responseBody = responseBody;
        }
    }

    private static String readFully(InputStream input) throws IOException {
        if (input == null) return "";
        StringBuilder result = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(input, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) result.append(line);
        }
        return result.toString();
    }

    private static String encode(String value) throws IOException {
        return URLEncoder.encode(value, StandardCharsets.UTF_8.name());
    }
}
