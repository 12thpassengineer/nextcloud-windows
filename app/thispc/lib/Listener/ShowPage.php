<?php

declare(strict_types=1);

// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\ThisPc\Listener;

use OCA\ThisPc\AppInfo\Application;
use OCP\AppFramework\Http\Events\BeforeTemplateRenderedEvent;
use OCP\Config\IUserConfig;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\IUserSession;
use OCP\User\Events\PostLoginEvent;
use OCP\Util;

/**
 * Lets the timeline show the photos in every folder, also in connected ones. Photos itself only looks in a folder named
 * "Photos" unless someone chooses otherwise, and whoever did keeps that choice.
 *
 * Also hides the way to the app store, which this version does not have.
 *
 * @template-implements IEventListener<Event>
 */
class ShowPage implements IEventListener {
	private const SOURCES = 'photosSourceFolders';

	public function __construct(
		private IUserConfig $userConfig,
		private IUserSession $session,
	) {
	}

	public function handle(Event $event): void {
		if ($event instanceof PostLoginEvent) {
			$this->chooseFolders($event->getUser()->getUID());
			return;
		}
		if ($event instanceof BeforeTemplateRenderedEvent && $event->isLoggedIn()) {
			Util::addStyle(Application::ID, 'everywhere');
			$user = $this->session->getUser();
			if ($user !== null) {
				$this->chooseFolders($user->getUID());
			}
		}
	}

	private function chooseFolders(string $user): void {
		if (!$this->userConfig->hasKey($user, 'photos', self::SOURCES)) {
			$this->userConfig->setValueString($user, 'photos', self::SOURCES, '["/"]');
		}
	}
}
