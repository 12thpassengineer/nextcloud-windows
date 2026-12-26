<?php

declare(strict_types=1);

// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\ThisPc\AppInfo;

use OC\Files\Filesystem;
use OCA\ThisPc\Limit;
use OCA\ThisPc\LimitedStorage;
use OCA\ThisPc\Listener\ShowPage;
use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCP\AppFramework\Http\Events\BeforeTemplateRenderedEvent;
use OCP\Files\IHomeStorage;
use OCP\Files\Storage\IStorage;
use OCP\User\Events\PostLoginEvent;
use OCP\Util;

class Application extends App implements IBootstrap {
	public const ID = 'thispc';

	public function __construct() {
		parent::__construct(self::ID);
	}

	public function register(IRegistrationContext $context): void {
		Util::connectHook('OC_Filesystem', 'preSetup', $this, 'addLimit');
		$context->registerEventListener(PostLoginEvent::class, ShowPage::class);
		$context->registerEventListener(BeforeTemplateRenderedEvent::class, ShowPage::class);
	}

	public function boot(IBootContext $context): void {
	}

	/** Puts the storage limit around the files people keep in Nextcloud. Connected folders are outside it. */
	public function addLimit(): void {
		Filesystem::addStorageWrapper(self::ID, function (string $mountPoint, IStorage $storage): IStorage {
			if (!$storage->instanceOfStorage(IHomeStorage::class)) {
				return $storage;
			}
			return new LimitedStorage(['storage' => $storage, 'limit' => $this->getContainer()->get(Limit::class)]);
		});
	}
}
