// SPDX-License-Identifier: AGPL-3.0-or-later
(() => {
  const EVERY_MS = 3000;
  const WORK = { folders: 'Reading connected folders', previews: 'Making previews' };

  const h = (tag, className, ...children) => {
    const element = document.createElement(tag);
    element.className = className;
    element.append(...children);
    return element;
  };

  const size = (bytes) => {
    for (const [unit, factor] of [['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2]]) {
      if (bytes >= factor) {
        const value = bytes / factor;
        return `${value.toLocaleString('en', { maximumFractionDigits: value < 10 ? 1 : 0 })} ${unit}`;
      }
    }
    return 'less than 1 MB';
  };

  const bar = (label, text, percent, limitPercent) => {
    const filled = h('span', 'thispc-filled');
    filled.style.width = `${Math.min(100, percent)}%`;
    const track = h('div', 'thispc-bar', filled);
    track.setAttribute('aria-hidden', 'true');
    if (limitPercent < 100) {
      const limit = h('span', 'thispc-limit');
      limit.style.left = `${limitPercent}%`;
      track.append(limit);
    }
    return h('li', '', h('div', 'thispc-head', h('span', '', label), h('strong', '', text)), track);
  };

  const section = (title, items, note) => h('section', '', h('h3', '', title), h('ul', '', ...items), ...(note ? [h('p', 'thispc-note', note)] : []));

  const show = ({ cpuPercent, cpuLimitPercent, memoryPercent, memoryLimitPercent, memoryBytes, progress = [], storage }) => {
    const sections = [
      section(
        'Resource usage',
        [
          bar('Processor', `${Math.round(cpuPercent)}%`, cpuPercent, cpuLimitPercent),
          bar('Memory', `${Math.round(memoryPercent)}%, ${size(memoryBytes)}`, memoryPercent, memoryLimitPercent),
        ],
        'What Nextcloud uses of this PC. The line marks the limit set in the Windows app.',
      ),
    ];
    if (progress.length > 0) {
      sections.push(
        section(
          'Progress',
          progress.map(({ name, total, completed, remaining }) =>
            bar(WORK[name] ?? name, `${completed.toLocaleString('en')} done, ${remaining.toLocaleString('en')} left`, (completed / total) * 100, 100),
          ),
        ),
      );
    }
    if (storage) {
      const { usedBytes, limitBytes, uploadedBytes, otherBytes, mappedBytes } = storage;
      sections.push(
        section(
          'Storage',
          [bar('Used of the limit', `${size(usedBytes)} of ${size(limitBytes)}`, (usedBytes / limitBytes) * 100, 100)],
          `People's files take ${size(uploadedBytes)}. Previews, apps, the database and backups take ${size(otherBytes)}. Connected folders have ${size(mappedBytes)}, which does not count toward the limit.`,
        ),
      );
    }
    document.getElementById('thispc-content').replaceChildren(...sections);
  };

  const refresh = async () => {
    const status = document.getElementById('thispc-status');
    const content = document.getElementById('thispc-content');
    try {
      const response = await fetch(OC.generateUrl('/apps/thispc/usage'), { headers: { requesttoken: OC.requestToken } });
      if (!response.ok) {
        throw new Error(String(response.status));
      }
      show(await response.json());
      status.hidden = true;
      content.hidden = false;
    } catch {
      status.textContent = 'The Windows app is not answering. Trying again.';
      status.hidden = false;
      content.hidden = true;
    }
    setTimeout(refresh, EVERY_MS);
  };

  const start = () => void refresh();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
