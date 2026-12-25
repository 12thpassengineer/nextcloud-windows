<?php

/**
 * Runs before every PHP file of Nextcloud, so Nextcloud itself stays exactly as it was released.
 *
 * Nextcloud looks for a few functions that PHP only has on Linux, and compares folder names as Linux writes them. PHP
 * looks for a function in the namespace of the calling code first, which is where the others take effect. The classes in
 * the "corrected" folder are made by build/base.ps1.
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

namespace NextcloudServer {
	function realpath(string $path): string|false {
		$real = \realpath($path);
		return $real === false ? false : str_replace('\\', '/', $real);
	}
}

namespace OC\Files\Storage {
	function realpath(string $path): string|false {
		return \NextcloudServer\realpath($path);
	}
}

namespace OC\Template {
	function realpath(string $path): string|false {
		return \NextcloudServer\realpath($path);
	}

	/** Nextcloud goes up until it reaches "/", which on Windows would never come after "C:/". */
	function dirname(string $path): string {
		$parent = str_replace('\\', '/', \dirname($path));
		return $parent === $path || $parent === '.' ? '/' : $parent;
	}
}

namespace {
	foreach (['dirname', 'MigrationService', 'SchemaChecker', 'Checker'] as $name) {
		require dirname(__DIR__, 2) . "/corrected/$name.php";
	}
}
