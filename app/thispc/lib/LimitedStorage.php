<?php

declare(strict_types=1);

// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\ThisPc;

use OC\Files\Storage\Wrapper\Quota;
use OCP\Files\FileInfo;

/**
 * Refuses new files once the limit is reached, in the way Nextcloud refuses them when someone's own quota is full.
 * Reading and deleting always work.
 */
class LimitedStorage extends Quota {
	private Limit $limit;

	public function __construct(array $parameters) {
		parent::__construct($parameters);
		$this->limit = $parameters['limit'];
	}

	public function getQuota(): int|float {
		return $this->limit->getFree() < 0 ? FileInfo::SPACE_UNLIMITED : PHP_INT_MAX;
	}

	public function free_space(string $path): int|float|false {
		$free = $this->getWrapperStorage()->free_space($path);
		$left = $this->limit->getFree();
		if ($left < 0) {
			return $free;
		}
		return is_bool($free) || $free < 0 ? $left : min($free, $left);
	}
}
