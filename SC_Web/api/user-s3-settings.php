<?php
/**
 * Owner S3 settings. The secret is written to MongoDB and is not returned.
 */

if (ob_get_level() > 0) {
    while (ob_get_level()) {
        ob_end_clean();
    }
}
ob_start();

ini_set('display_errors', 0);
error_reporting(E_ALL & ~E_WARNING & ~E_NOTICE & ~E_DEPRECATED);

if (session_status() == PHP_SESSION_NONE) {
    session_start();
}

header('Content-Type: application/json');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    ob_end_clean();
    http_response_code(200);
    exit;
}

require_once(__DIR__ . '/../config.php');
require_once(__DIR__ . '/../includes/auth.php');
require_once(__DIR__ . '/../includes/sclib_client.php');

function s3_settings_json(int $code, array $payload): void {
    ob_end_clean();
    http_response_code($code);
    echo json_encode($payload);
    exit;
}

try {
    if (!isAuthenticated()) {
        s3_settings_json(401, ['success' => false, 'error' => 'Authentication required']);
    }
    $user = getCurrentUser();
    $sessionEmail = strtolower(trim((string) ($user['email'] ?? '')));
    $requested = strtolower(trim((string) ($_GET['user_email'] ?? $sessionEmail)));
    if ($requested === '') {
        $requested = $sessionEmail;
    }
    if ($requested !== $sessionEmail && !isPortalAdmin($sessionEmail)) {
        s3_settings_json(403, ['success' => false, 'error' => 'You can only edit your own S3 settings']);
    }

    $client = getSCLibClient();
    if ($_SERVER['REQUEST_METHOD'] === 'GET') {
        $saved = $client->makeRequest('/api/v1/user/s3-settings', 'GET', null, ['user_email' => $requested]);
        s3_settings_json(200, $saved);
    }
    if ($_SERVER['REQUEST_METHOD'] !== 'PUT' && $_SERVER['REQUEST_METHOD'] !== 'POST') {
        s3_settings_json(405, ['success' => false, 'error' => 'Method not allowed']);
    }
    $body = json_decode(file_get_contents('php://input') ?: '', true);
    if (!is_array($body)) {
        s3_settings_json(400, ['success' => false, 'error' => 'Invalid JSON body']);
    }
    $payload = [
        'user_email' => $requested,
        'endpoint' => $body['endpoint'] ?? '',
        'region' => $body['region'] ?? '',
        'bucket' => $body['bucket'] ?? '',
        'prefix' => $body['prefix'] ?? '',
        'access_key_id' => $body['access_key_id'] ?? '',
    ];
    $secret = $body['secret_access_key'] ?? '';
    if (is_string($secret) && $secret !== '') {
        $payload['secret_access_key'] = $secret;
    }
    $saved = $client->makeRequest('/api/v1/user/s3-settings', 'PUT', $payload);
    s3_settings_json(200, $saved);
} catch (Exception $e) {
    s3_settings_json(502, ['success' => false, 'error' => $e->getMessage()]);
}
