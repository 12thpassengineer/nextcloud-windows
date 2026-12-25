<?php

/**
 * Nextcloud's own command line, with its arguments read from the input so passwords never appear in a command line.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

$argv = ['occ', ...json_decode(stream_get_contents(STDIN), true, 8, JSON_THROW_ON_ERROR)];
$argc = count($argv);
$_SERVER['argv'] = $argv;
$_SERVER['argc'] = $argc;

require getcwd() . '/console.php';
