/** Core modules that fit the PicoCalc's Pico-footprint socket. */

export type ModuleId = 'pico' | 'pico2' | 'picolipo2' | 'esp32p4';

export interface ModuleSpec {
  id: ModuleId;
  name: string;
  chip: 'rp2040' | 'rp2350a' | 'rp2350b' | 'esp32p4';
  flashSize: number;
  /** Folder on the SD card that holds firmware for this module (as on a real PicoCalc). */
  appsFolder: string;
  /** The 8 MB PSRAM on the PicoCalc mainboard (PIO, GP2/3/20/21) is usable. */
  boardPsram: boolean;
  /** PSRAM on the module itself (QMI CS1 on RP2350). */
  modulePsram: number;
  emulated: boolean;
}

const MB = 1024 * 1024;

export const MODULES: ModuleSpec[] = [
  {
    id: 'pico',
    name: 'Raspberry Pi Pico (RP2040)',
    chip: 'rp2040',
    flashSize: 2 * MB,
    appsFolder: 'pico1-apps',
    boardPsram: true,
    modulePsram: 0,
    emulated: true,
  },
  {
    id: 'pico2',
    name: 'Raspberry Pi Pico 2 (RP2350A)',
    chip: 'rp2350a',
    flashSize: 4 * MB,
    appsFolder: 'pico2-apps',
    boardPsram: true,
    modulePsram: 0,
    emulated: true,
  },
  {
    id: 'picolipo2',
    name: 'Pimoroni Pico LiPo 2 (RP2350B)',
    chip: 'rp2350b',
    flashSize: 16 * MB,
    appsFolder: 'pico2-apps',
    boardPsram: true,
    modulePsram: 8 * MB,
    emulated: true,
  },
  {
    id: 'esp32p4',
    name: 'ESP32-P4 core',
    chip: 'esp32p4',
    flashSize: 16 * MB,
    appsFolder: 'esp32p4-apps',
    boardPsram: false,
    modulePsram: 32 * MB,
    emulated: true,
  },
];

export function getModule(id: ModuleId): ModuleSpec {
  const m = MODULES.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown module ${id}`);
  return m;
}
