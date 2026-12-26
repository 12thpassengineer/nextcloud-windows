<?php

/**
 * Makes a certificate for this PC, for a secure connection without buying one.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

$input = json_decode(stream_get_contents(STDIN), true, 8, JSON_THROW_ON_ERROR);

$names = [];
foreach ($input['names'] as $index => $name) {
	$names[] = (filter_var($name, FILTER_VALIDATE_IP) ? 'IP.' : 'DNS.') . ($index + 1) . " = $name";
}
$file = tempnam(sys_get_temp_dir(), 'certificate');
file_put_contents($file, implode("\n", [
	'[ req ]',
	'distinguished_name = subject',
	'[ subject ]',
	'[ server ]',
	'basicConstraints = critical, CA:FALSE',
	'keyUsage = critical, digitalSignature, keyEncipherment',
	'extendedKeyUsage = serverAuth',
	'subjectAltName = @names',
	'[ names ]',
	...$names,
	'',
]));

try {
	$options = ['config' => $file, 'digest_alg' => 'sha256', 'private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA, 'x509_extensions' => 'server'];
	$key = openssl_pkey_new($options);
	$request = $key ? openssl_csr_new(['commonName' => $input['names'][0]], $key, $options) : false;
	// Phones refuse certificates that are valid for longer.
	$certificate = $request ? openssl_csr_sign($request, null, $key, 820, $options, random_int(1, PHP_INT_MAX)) : false;
	if (!$certificate || !openssl_x509_export($certificate, $certificateText) || !openssl_pkey_export($key, $keyText, null, $options)) {
		throw new RuntimeException((string)openssl_error_string());
	}
} finally {
	unlink($file);
}

echo "\nnextcloud-server:" . json_encode(['certificate' => $certificateText, 'key' => $keyText], JSON_THROW_ON_ERROR) . "\n";
