<?php

/**
 * Says whether a name and password belong to an admin. Only the window of this app asks, on this PC.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

$account = json_decode(stream_get_contents(STDIN), true, 8, JSON_THROW_ON_ERROR);

define('OC_CONSOLE', 1);
require getcwd() . '/lib/base.php';

$users = \OCP\Server::get(\OCP\IUserManager::class);
$name = trim((string)$account['name']);
$user = $users->checkPassword($name, (string)$account['password']);
if ($user === false && str_contains($name, '@')) {
	foreach ($users->getByEmail($name) as $candidate) {
		$user = $users->checkPassword($candidate->getUID(), (string)$account['password']);
		if ($user !== false) {
			break;
		}
	}
}

$result = $user === false || !$user->isEnabled()
	? ['isKnown' => false]
	: [
		'isKnown' => true,
		'isAdmin' => \OCP\Server::get(\OCP\IGroupManager::class)->isAdmin($user->getUID()),
		'id' => $user->getUID(),
		'name' => $user->getDisplayName(),
	];

echo "\nnextcloud-server:" . json_encode($result, JSON_THROW_ON_ERROR) . "\n";
