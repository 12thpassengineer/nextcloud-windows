<?php

declare(strict_types=1);

// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\ThisPc;

use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Files\FileInfo;
use OCP\ICacheFactory;
use OCP\IConfig;
use OCP\IDBConnection;

/** The limit for everything Nextcloud stores, which the admin sets in the Windows app. */
class Limit {
	private const REMEMBERED_SECONDS = 5;
	private const PARTS = ['files', 'files_trashbin', 'files_versions', 'uploads'];

	public function __construct(
		private IConfig $config,
		private IDBConnection $database,
		private ICacheFactory $caches,
	) {
	}

	/** The space that is left within the limit, or a negative number if there is no limit. */
	public function getFree(): int {
		$file = $this->config->getSystemValue('nextcloud_server_for_windows', [])['policyFile'] ?? null;
		$content = is_string($file) ? @file_get_contents($file) : false;
		$policy = $content === false ? null : json_decode($content, true);
		if (!is_array($policy) || !isset($policy['limitBytes'])) {
			return FileInfo::SPACE_UNKNOWN;
		}
		return max(0, (int)$policy['limitBytes'] - (int)($policy['otherBytes'] ?? 0) - $this->getSizeOfHomes());
	}

	/** What everyone keeps in Nextcloud together, with deleted files and older versions. */
	private function getSizeOfHomes(): int {
		$cache = $this->caches->createDistributed('thispc');
		$size = $cache->get('homes');
		if ($size === null) {
			$query = $this->database->getQueryBuilder();
			$query->select($query->func()->sum('f.size'))
				->from('filecache', 'f')
				->innerJoin('f', 'storages', 's', $query->expr()->eq('s.numeric_id', 'f.storage'))
				->where($query->expr()->in('f.path_hash', $query->createNamedParameter(array_map(md5(...), self::PARTS), IQueryBuilder::PARAM_STR_ARRAY)))
				->andWhere($query->expr()->like('s.id', $query->createNamedParameter('home::%')))
				->andWhere($query->expr()->gt('f.size', $query->createNamedParameter(0)));
			$result = $query->executeQuery();
			$size = (int)$result->fetchOne();
			$result->closeCursor();
			$cache->set('homes', $size, self::REMEMBERED_SECONDS);
		}
		return (int)$size;
	}
}
