<?php

/**
 * Runs before every PHP file of Nextcloud, so Nextcloud itself stays exactly as it was released.
 *
 * Nextcloud looks for a few functions that PHP only has on Linux, and compares folder names as Linux writes them. PHP
 * looks for a function in the namespace of the calling code first, which is where the second one takes effect.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

namespace {
	if (!function_exists('posix_getuid')) {
		/** On Windows fileowner() is 0 for every file, so this makes the owner and the user of this program the same. */
		function posix_getuid(): int {
			return 0;
		}
	}

	if (!function_exists('posix_getpwuid')) {
		function posix_getpwuid(int $user): array|false {
			return $user === 0 ? ['name' => get_current_user(), 'uid' => 0, 'gid' => 0] : false;
		}
	}
}

namespace OC\Files\Storage {
	function realpath(string $path): string|false {
		$real = \realpath($path);
		return $real === false ? false : str_replace('\\', '/', $real);
	}
}
