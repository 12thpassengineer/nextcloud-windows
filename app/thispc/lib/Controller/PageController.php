<?php

declare(strict_types=1);

// SPDX-License-Identifier: AGPL-3.0-or-later

namespace OCA\ThisPc\Controller;

use OCA\ThisPc\AppInfo\Application;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IConfig;
use OCP\IRequest;
use OCP\Util;

/** Only admins can open these, which is what Nextcloud requires unless a controller says otherwise. */
class PageController extends Controller {
	public function __construct(
		IRequest $request,
		private IConfig $config,
	) {
		parent::__construct(Application::ID, $request);
	}

	#[NoCSRFRequired]
	public function index(): TemplateResponse {
		Util::addScript(Application::ID, 'main');
		Util::addStyle(Application::ID, 'main');
		return new TemplateResponse(Application::ID, 'main');
	}

	/** The Windows app measures this, and answers on this PC only. */
	public function usage(): DataResponse {
		$url = $this->config->getSystemValue('nextcloud_server_for_windows', [])['usageUrl'] ?? '';
		$context = stream_context_create(['http' => ['timeout' => 5, 'ignore_errors' => false]]);
		$answer = is_string($url) && str_starts_with($url, 'http://127.0.0.1:') ? @file_get_contents($url, false, $context) : false;
		$usage = $answer === false ? null : json_decode($answer, true);
		if (!is_array($usage)) {
			return new DataResponse([], Http::STATUS_SERVICE_UNAVAILABLE);
		}
		return new DataResponse($usage);
	}
}
