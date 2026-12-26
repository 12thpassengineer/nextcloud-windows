// The settings of the web server, after the example in Nextcloud's documentation.
import path from 'node:path';
import { toForwardSlashes } from './php.mjs';

// Windows programs can change what Windows says a file type is, so the ones browsers are strict about are fixed here.
const TYPES = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  wasm: 'application/wasm',
  json: 'application/json',
  woff: 'font/woff',
  woff2: 'font/woff2',
};
const STATIC = 'css|js|mjs|svg|gif|ico|jpg|jpeg|png|webp|avif|html|ttf|otf|woff2?|wasm|tflite|map|bcmap|pfb|ftl|mp3|mp4|ogg|flac|webm|json|txt|pdf';

const quote = (value) => `"${toForwardSlashes(value)}"`;

export const formatWebServer = ({ app, port, phpPort, logFile, storageFolder, https }) => {
  const root = path.join(app, 'nextcloud');
  const files = (folder) => `
		root * ${quote(folder)}
		header Cache-Control "public, max-age=15778463"
${Object.entries(TYPES)
  .map(([extension, type]) => `		@${extension} path *.${extension}\n		header @${extension} Content-Type "${type}"`)
  .join('\n')}
		file_server`;
  return `{
	admin off
	auto_https off
	persist_config off
	storage file_system ${quote(storageFolder)}
	servers {
		protocols h1 h2
	}${https ? `\n	default_sni ${https.name}\n	fallback_sni ${https.name}` : ''}
	log {
		output file ${quote(logFile)} {
			roll_size 10MiB
			roll_keep 1
		}
		level WARN
	}
}

(php) {
	reverse_proxy 127.0.0.1:${phpPort} {
		transport fastcgi {
			root ${quote(root)}
			split .php
			env front_controller_active true
			env modHeadersAvailable true
			dial_timeout 60s
			read_timeout 1h
			write_timeout 1h
		}
	}
}

(site) {
	encode zstd gzip
	header {
		Referrer-Policy no-referrer
		X-Content-Type-Options nosniff
		X-Frame-Options SAMEORIGIN
		X-Permitted-Cross-Domain-Policies none
		X-Robots-Tag "noindex, nofollow"
		-Server
		-X-Powered-By
	}

	route {
		redir /.well-known/carddav /remote.php/dav/ 301
		redir /.well-known/caldav /remote.php/dav/ 301

		@private {
			path_regexp ^/(?:build|tests|config|lib|3rdparty|templates|data)(?:$|/)|^/(?:\\.|autotest|occ|issue|indie|db_|console)
			not path /.well-known/*
		}
		respond @private 404

		# Only the apps that came with this version have been tested, so there is no way to add, update or remove one.
		@apps path_regexp ^/ocs/v[12]\\.php/(?:apps/appstore|cloud/apps)(?:$|/)
		respond @apps "Apps can't be changed here." 403
		@store path_regexp ^(?:/index\\.php)?/(?:settings/apps|apps/appstore)(?:$|/)
		redir @store /apps/files/ 302

		# The same pages as in runtime/php/windows.php. An address of another one leads to the first that is left.
		@admin {
			method GET
			path_regexp ^(?:/index\\.php)?/settings/admin(?:/[^/]*)?/?$
			not path_regexp /settings/admin/sharing/?$
		}
		redir @admin /settings/admin/sharing 302
		@personal {
			method GET
			path_regexp ^(?:/index\\.php)?/settings/user/[^/]+/?$
			not path_regexp /settings/user/(?:profile-contact|language-locale|security|notifications|theming)/?$
		}
		redir @personal /settings/user 302

		@static {
			path_regexp \\.(?:${STATIC})$
			file {
				root ${quote(root)}
				try_files {path}
			}
		}
		handle @static {${files(root).replaceAll(/^/gm, '\t')}
		}

		@provider path /ocs-provider /ocs-provider/
		rewrite @provider /ocs-provider/index.php

		@php path_regexp ^/(?:index|remote|public|cron|status|core/ajax/update|ocs/v[12]|ocs-provider/.+)\\.php(?:$|/)
		handle @php {
			import php
		}

		handle {
			rewrite * /index.php{uri}
			import php
		}
	}
}

http://:${port} {${
    https
      ? `
	@others not remote_ip 127.0.0.1 ::1
	redir @others https://${https.isBought ? https.name : '{host}'}${https.port === 443 ? '' : `:${https.port}`}{uri} 307`
      : ''
  }
	import site
}
${
    https
      ? `
https://:${https.port} {
	tls ${quote(https.certificate)} ${quote(https.key)}
	import site
}
`
      : ''
  }`;
};
