// The choices that appear both during setup and later in the settings.
import { checkbox, count, h, slider } from './parts.js';

/** How much of this PC Nextcloud may use. Changes the given resources as the user moves the controls. */
export const performanceChoices = ({ limits }, resources, onChange = () => {}) => {
  const change = (patch) => {
    Object.assign(resources, patch);
    onChange();
  };
  const least = (part, value) => Math.min(part.most, Math.max(part.least, value));
  return h(
    'div',
    { class: 'stack' },
    slider(
      {
        label: 'Processor',
        ...limits.cpu,
        step: 5,
        value: least(limits.cpu, resources.cpuPercent),
        describe: (value) => `At most ${value}%, spread over ${count(limits.cpu.threads, 'thread', 'threads')}`,
      },
      (cpuPercent) => change({ cpuPercent }),
    ),
    slider(
      {
        label: 'Memory',
        ...limits.memory,
        step: 5,
        value: least(limits.memory, resources.memoryPercent),
        describe: (value) => `At most ${value}%, ${((limits.memory.totalGb * value) / 100).toFixed(1)} of ${limits.memory.totalGb.toFixed(1)} GB`,
      },
      (memoryPercent) => change({ memoryPercent }),
    ),
  );
};

export const getSuggestedResources = ({ limits }) => ({
  cpuPercent: limits.cpu.suggested,
  memoryPercent: limits.memory.suggested,
});

/** Running in the background. Both are off until the user turns them on. */
export const backgroundChoices = (background, onChange = () => {}) =>
  h(
    'div',
    { class: 'stack' },
    h(
      'div',
      {},
      checkbox(
        {
          label: 'Keep running when I close the window',
          note: 'Nextcloud stays in the system tray, next to the clock.',
          checked: background.keepInTray,
        },
        (keepInTray) => onChange(Object.assign(background, { keepInTray })),
      ),
      checkbox(
        {
          label: 'Start Nextcloud when I sign in to Windows',
          note: 'You can also change this in Windows Settings, under Startup apps.',
          checked: background.startWithWindows,
        },
        (startWithWindows) => onChange(Object.assign(background, { startWithWindows })),
      ),
    ),
    h(
      'p',
      { class: 'notice' },
      'While Nextcloud runs in the background it can use the processor and memory, for example when a phone uploads photos. On a laptop that also uses the battery.',
    ),
  );
