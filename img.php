<?php
// Image proxy for the "Customize" URL feature.
//
// Cross-origin images are proxied here so detection can read them without
// CORS. This is an open proxy by design for this toy app, but it is
// hardened against the usual abuse cases: scheme/IP validation, redirect
// re-validation, single fetch, byte cap, and correct error statuses.
//
// Single fetch: the image is downloaded once into memory (capped), checked
// with getimagesizefromstring(), then echoed. Never two fetches (the old
// getimagesize($url) + readfile($url) could serve different bytes on each).

function fail(int $code, string $message): void {
    if (ob_get_level() > 0) ob_clean();
    http_response_code($code);
    header('Content-Type: text/plain; charset=utf-8');
    echo $message;
    exit;
}

ob_start(); // buffer any stray warnings so they can never corrupt the image

$url = $_GET['url'] ?? '';
if ($url === '') {
    fail(400, 'Missing url parameter');
}

$parsed = parse_url($url);
if ($parsed === false || !isset($parsed['scheme'], $parsed['host'])
    || !in_array(strtolower($parsed['scheme']), ['http', 'https'], true)) {
    fail(400, 'Invalid URL');
}

// Block private / loopback / link-local targets (SSRF to metadata
// endpoints, localhost services, LAN hosts) — also re-checked per redirect.
function host_is_public(string $host): bool {
    $host = trim(strtolower($host), '[]');
    if ($host === 'localhost' || str_ends_with($host, '.local') || str_ends_with($host, '.internal')) {
        return false;
    }
    if (filter_var($host, FILTER_VALIDATE_IP)) {
        return filter_var($host, FILTER_VALIDATE_IP,
            FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false;
    }
    $records = dns_get_record($host, DNS_A + DNS_AAAA);
    if ($records === false || $records === []) {
        return false; // unresolvable here; treat as blocked
    }
    foreach ($records as $r) {
        $ip = $r['ip'] ?? $r['ipv6'] ?? null;
        if ($ip !== null && filter_var($ip, FILTER_VALIDATE_IP,
            FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false) {
            return false;
        }
    }
    return true;
}

if (!host_is_public($parsed['host'])) {
    fail(403, 'URL host is not allowed');
}

$maxBytes = 10 * 1024 * 1024; // 10 MB
$body = '';
$mime = null;
$status = 0;
$redirectUrl = null;

$ch = curl_init($url);
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_FOLLOWLOCATION => false, // redirects followed manually below
    CURLOPT_MAXREDIRS => 0,
    CURLOPT_CONNECTTIMEOUT => 5,
    CURLOPT_TIMEOUT => 15,
    CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
    CURLOPT_USERAGENT => 'DealWithIt/2 img-proxy',
    CURLOPT_HEADERFUNCTION => function ($ch, $header) use (&$redirectUrl) {
        if (stripos($header, 'Location: ') === 0) {
            $redirectUrl = trim(substr($header, 10));
        }
        return strlen($header);
    },
    CURLOPT_WRITEFUNCTION => function ($ch, $chunk) use (&$body, $maxBytes) {
        if (strlen($body) + strlen($chunk) > $maxBytes) {
            return 0; // abort: over the cap
        }
        $body .= $chunk;
        return strlen($chunk);
    },
]);

// Follow redirects manually, re-validating the host at every hop.
for ($hop = 0; $hop <= 5; $hop++) {
    $body = '';
    $redirectUrl = null;
    $raw = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $errNo = curl_errno($ch);
    if ($errNo !== 0) {
        fail(502, 'Failed to fetch image');
    }
    if (in_array($status, [301, 302, 303, 307, 308], true)) {
        if (!$redirectUrl || $hop === 5) {
            fail(502, 'Too many redirects');
        }
        $next = parse_url($redirectUrl);
        if ($next === false || !isset($next['host']) || !host_is_public($next['host'])) {
            fail(403, 'Redirect target is not allowed');
        }
        curl_setopt($ch, CURLOPT_URL, $redirectUrl);
        continue;
    }
    break;
}
// No curl_close(): the handle is freed automatically (PHP >= 8.0); calling
// it emits a deprecation notice that would corrupt the image body.

if ($status < 200 || $status >= 300) {
    fail(502, 'Upstream image fetch failed (HTTP ' . $status . ')');
}

$info = @getimagesizefromstring($body);
if ($info === false || stripos($info['mime'] ?? '', 'image/') !== 0) {
    fail(415, 'URL is not an image');
}
$mime = $info['mime'];

header('Content-Type: ' . $mime);
header('Content-Length: ' . strlen($body));
header('X-Content-Type-Options: nosniff');
header('Cache-Control: private, max-age=300');
if (ob_get_level() > 0) ob_clean();
echo $body;
