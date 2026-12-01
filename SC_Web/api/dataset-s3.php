<?php
/**
 * Dataset S3 quote, rate consent, move, and abort.
 * The portal session user is the only identity sent to the API.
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

function dataset_s3_json(int $code, array $payload): void {
    ob_end_clean();
    http_response_code($code);
    echo json_encode($payload);
    exit;
}

try {
    if (!isAuthenticated()) {
        dataset_s3_json(401, ['success' => false, 'error' => 'Authentication required']);
    }
    $user = getCurrentUser();
    $email = strtolower(trim((string) ($user['email'] ?? '')));
    $dataset = trim((string) ($_GET['dataset'] ?? ''));
    if ($dataset === '') {
        dataset_s3_json(400, ['success' => false, 'error' => 'dataset is required']);
    }
    $client = getSCLibClient();
    $encoded = rawurlencode($dataset);
    if ($_SERVER['REQUEST_METHOD'] === 'GET') {
        $quote = $client->makeRequest("/api/v1/datasets/{$encoded}/size", 'GET', null, ['user_email' => $email]);
        dataset_s3_json(200, $quote);
    }
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
        dataset_s3_json(405, ['success' => false, 'error' => 'Method not allowed']);
    }
    $body = json_decode(file_get_contents('php://input') ?: '', true);
    $action = is_array($body) ? (string) ($body['action'] ?? '') : '';
    $path = [
        'consent' => "/api/v1/datasets/{$encoded}/s3-consent",
        'move' => "/api/v1/datasets/{$encoded}/move-to-s3",
        'abort' => "/api/v1/datasets/{$encoded}/s3-move-abort",
    ][$action] ?? '';
    if ($path === '') {
        dataset_s3_json(400, ['success' => false, 'error' => 'action must be consent, move, or abort']);
    }
    $result = $client->makeRequest($path, 'POST', ['user_email' => $email]);
    dataset_s3_json(200, $result);
} catch (Exception $e) {
    dataset_s3_json(409, ['success' => false, 'error' => $e->getMessage()]);
}
