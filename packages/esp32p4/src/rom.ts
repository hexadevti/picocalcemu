/** The ESP32-P4 rev 3 boot ROM blob (made by scripts/mkrom.ts), for fetch() in the browser or Node. */
export const ROM_URL = new URL('../rom/esp32p4_rev300_rom.bin', import.meta.url).href;
