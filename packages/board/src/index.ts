export * from './picocalc.js';
export * from './picocalc-p4.js';
import type { PicoCalc } from './picocalc.js';
import type { PicoCalcP4 } from './picocalc-p4.js';
/** A PicoCalc with any core module. */
export type Board = PicoCalc | PicoCalcP4;
export * from './modules.js';
export * from './keymap.js';
export * from './firmware.js';
export { ST7365P, LCD_WIDTH, LCD_HEIGHT } from './devices/st7365p.js';
export { SouthBridge, KeyState, REG, SOUTHBRIDGE_ADDR } from './devices/southbridge.js';
export { PsramSpi } from './devices/psram-spi.js';
export { PwmAudio, AUDIO_SAMPLE_RATE } from './devices/pwm-audio.js';
export {
  SdCardSpi,
  MemoryBlockDevice,
  SECTOR_SIZE,
  crc16,
  type BlockDevice,
} from './devices/sdcard-spi.js';
export { KeyEventQueue, KEY_EVENT_GAP_MS, KEY_RELEASE_GAP_MS } from './devices/key-queue.js';
export { ROM_URL as P4_ROM_URL } from '@picocalc/esp32p4';
