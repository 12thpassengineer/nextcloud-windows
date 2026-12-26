// The pieces every page is built from.

export const h = (tag, props = {}, ...children) => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) {
      element.addEventListener(name.slice(2), value);
    } else if (typeof value === 'boolean') {
      element.toggleAttribute(name, value);
    } else if (value !== undefined && value !== null) {
      element.setAttribute(name, value);
    }
  }
  element.append(...children.flat().filter((child) => child !== undefined && child !== null && child !== false));
  return element;
};

// Characters of the icon font that comes with Windows.
const ICONS = {
  home: '\uE80F',
  folder: '\uE8B7',
  drive: '\uEDA2',
  speed: '\uEC4A',
  background: '\uE7E8',
  lock: '\uE72E',
  repair: '\uE90F',
  good: '\uE73E',
  warn: '\uE7BA',
  bad: '\uE711',
  info: '\uE946',
};

export const icon = (name) => h('span', { class: `icon icon-${name}`, 'aria-hidden': 'true' }, ICONS[name]);

const GIB = 1024 ** 3;
const numbers = new Intl.NumberFormat('en', { maximumFractionDigits: 0 });
const fractions = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

export const count = (value, one, many) => `${numbers.format(value)} ${value === 1 ? one : many}`;

export const size = (bytes) => {
  for (const [unit, factor] of [
    ['TB', 1024 ** 4],
    ['GB', GIB],
    ['MB', 1024 ** 2],
  ]) {
    if (bytes >= factor) {
      const value = bytes / factor;
      return `${(value < 10 ? fractions : numbers).format(value)} ${unit}`;
    }
  }
  return bytes > 0 ? 'less than 1 MB' : '0 GB';
};

export const describeFiles = ({ files, bytes }) => {
  const total = count(files, 'file', 'files');
  return bytes > 0 ? `${total}, ${size(bytes)}` : total;
};

/** A button that shows it is busy, and reports what went wrong beside it. */
export const actionButton = ({ label, busy, kind = 'plain', report, disabled = false }, action) => {
  const button = h('button', { class: `button ${kind}`, type: 'button', disabled }, label);
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = busy ?? label;
    report?.('');
    try {
      await action();
    } catch (error) {
      report?.(error.message);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
  return button;
};

/** Where a page says what went wrong. Screen readers read it out when it changes. */
export const createReport = () => {
  const element = h('p', { class: 'report', role: 'alert' });
  const report = (message) => {
    element.textContent = message;
  };
  return { element, report };
};

export const checkbox = ({ label, note, checked, disabled }, onChange) => {
  const input = h('input', { type: 'checkbox', disabled: !!disabled });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return h('label', { class: 'choice' }, input, h('span', {}, h('span', { class: 'choice-label' }, label), note && h('span', { class: 'note' }, note)));
};

export const radios = ({ name, legend, options, value }, onChange) =>
  h(
    'fieldset',
    { class: 'radios' },
    h('legend', {}, legend),
    options.map((option) => {
      const input = h('input', { type: 'radio', name, value: String(option.value), disabled: !!option.disabled });
      input.checked = option.value === value;
      input.addEventListener('change', () => onChange(option.value));
      return h('label', { class: 'choice' }, input, h('span', {}, h('span', { class: 'choice-label' }, option.label), option.note && h('span', { class: 'note' }, option.note)));
    }),
  );

export const slider = ({ label, least, most, step = 1, value, describe }, onInput) => {
  const output = h('output', { class: 'slider-value' });
  const input = h('input', { type: 'range', min: least, max: most, step, 'aria-label': label, disabled: least >= most });
  const update = () => {
    const current = Number(input.value);
    output.textContent = describe(current);
    input.setAttribute('aria-valuetext', output.textContent);
    input.style.setProperty('--filled', `${((current - least) / Math.max(1, most - least)) * 100}%`);
  };
  input.value = value;
  input.addEventListener('input', () => {
    update();
    onInput(Number(input.value));
  });
  update();
  return h('div', { class: 'slider' }, h('div', { class: 'slider-head' }, h('span', {}, label), output), input);
};

/** A drive drawn to scale: what is on it, what Nextcloud may use for its files, and what stays free. */
export const createDriveMap = ({ drive, uploadedBytes, otherBytes, usedBytes, mappedBytes, limitBytes }) => {
  const used = drive.totalBytes - drive.freeBytes;
  const parts = {
    other: { label: 'Other files' },
    folders: { label: 'Connected folders' },
    uploaded: { label: "People's files" },
    previews: { label: 'Previews, apps, database and backups' },
    room: { label: 'Room left for Nextcloud' },
    free: { label: 'Stays free' },
  };
  for (const [name, part] of Object.entries(parts)) {
    part.segment = h('span', { class: `segment ${name}` });
    part.amount = h('span', { class: 'amount' });
    part.row = h('li', {}, h('span', { class: `swatch ${name}`, 'aria-hidden': 'true' }), h('span', {}, part.label), part.amount);
  }

  const update = (limit) => {
    const room = Math.max(0, Math.min(limit - usedBytes, drive.freeBytes));
    const amounts = {
      other: Math.max(0, used - usedBytes - mappedBytes),
      folders: mappedBytes,
      uploaded: uploadedBytes,
      previews: otherBytes,
      room,
      free: drive.freeBytes - room,
    };
    for (const [name, { segment, amount, row }] of Object.entries(parts)) {
      segment.style.width = `${(amounts[name] / drive.totalBytes) * 100}%`;
      amount.textContent = size(amounts[name]);
      row.hidden = amounts[name] === 0 && ['folders', 'uploaded', 'previews'].includes(name);
    }
  };
  update(limitBytes);

  const element = h(
    'figure',
    { class: 'drive' },
    h('figcaption', {}, `Drive ${drive.root.replace('\\', '')}`, h('span', { class: 'drive-size' }, size(drive.totalBytes))),
    h('div', { class: 'strip', 'aria-hidden': 'true' }, Object.values(parts).map(({ segment }) => segment)),
    h('ul', { class: 'legend' }, Object.values(parts).map(({ row }) => row)),
  );
  return { element, update };
};

/** The map with the slider that sets the limit. */
export const createLimitControl = (location, limitBytes, onInput) => {
  const { drive, leastBytes, mostBytes, usedBytes } = location;
  const map = createDriveMap({ ...location, limitBytes });
  const least = Math.ceil(leastBytes / GIB);
  const most = Math.floor(mostBytes / GIB);
  const describe = (gigabytes) => {
    const share = Math.round(((gigabytes * GIB - usedBytes) / drive.freeBytes) * 100);
    return `${size(gigabytes * GIB)}, ${Math.max(0, share)}% of the free space`;
  };
  const control = slider(
    { label: 'Limit for everything Nextcloud stores', least, most, value: Math.round(limitBytes / GIB), describe },
    (gigabytes) => {
      map.update(gigabytes * GIB);
      onInput(gigabytes * GIB);
    },
  );
  return h('div', { class: 'limit' }, control, map.element);
};
