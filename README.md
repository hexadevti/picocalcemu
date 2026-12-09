# PicoCalc Emulator

An emulator for the [ClockworkPi PicoCalc](https://www.clockworkpi.com/picocalc) that runs in the browser. It emulates the whole device: the core module, the 320×320 LCD, the keyboard, the SD card, audio and the battery. Real firmware runs on it unchanged.

**Try it: https://picocalc-emu.hexadevit.com/**

![The emulator in a desktop browser](docs/images/desktop.png)

## Features

- **Four core modules:** Raspberry Pi Pico (RP2040), Raspberry Pi Pico 2 (RP2350A), Pimoroni Pico LiPo 2 (RP2350B) and the ESP32-P4 core. A JIT compiles the firmware's machine code so it runs at the real clock speed.
- **Real firmware:** the uf2 loader, MicroPython, PicoMite BASIC, Fuzix, NES and Apple II (emu8) emulators, uLisp, Picoware and more. Put a `.uf2` (or an ESP32-P4 `.bin`) on the SD card and press **Flash**.
- **SD card kept in the browser:** a FAT32 card stored in the browser between visits, with a file manager. You can drag and drop files or whole folders, sync a folder on your PC, and export or import the whole card as an `.img`.
- **Send files from another computer:** press **Receive from PC**, then open `/send.html` on any computer and enter the code. That page shows the card's folders, so you can pick where each file goes.
- **Keyboard and sound:** your PC keyboard types on the PicoCalc. Full screen with keyboard lock passes shortcuts such as Ctrl+Esc and Alt+Tab to the firmware. PWM audio plays through the browser, with the volume wheel on the device's edge.
- **Phones:** a touch layout with an optional full-screen mode. The site installs as an app (Add to Home Screen) and works offline.
- **Serial console:** shows what the firmware prints on UART0 and lets you type back.

| Loader menu | MicroPython REPL |
| :---: | :---: |
| ![The PicoCalc UF2 loader listing the apps on the SD card](docs/images/loader.png) | ![MicroPython running on the emulated RP2040](docs/images/micropython.png) |

On an iPhone (simulated, installed as an app):

| Normal view | Full screen | Options |
| :---: | :---: | :---: |
| <img src="docs/images/iphone.png" alt="The emulator inside a simulated iPhone frame, running as an installed app" width="260"> | <img src="docs/images/iphone-full.png" alt="The emulator in full screen inside a simulated iPhone frame, with the keyboard filling the screen" width="260"> | <img src="docs/images/iphone-options.png" alt="The Options sheet open on a simulated iPhone, showing the core module, battery and SD card controls" width="260"> |

Sending files from a PC, straight into a folder on the emulated SD card:

![The send page browsing the emulated SD card](docs/images/send.png)

## Using it

1. Open https://picocalc-emu.hexadevit.com/ and wait for the SD card to download. This happens on the first visit only.
2. The Pico module boots the uf2 loader. Use ↑/↓ and Enter to start an app.
3. Change the board with **Core module**. Each module keeps its own flash, so what you install survives a reload.
4. Press **? Help** on the page for keys, the power and reset button, and SD card tips.

## Development

You need Node.js 22 or newer and pnpm.

```sh
pnpm install
pnpm dev         # Vite dev server for the web app
pnpm test        # unit tests
pnpm typecheck
pnpm build       # production build in packages/web/dist
```

The site is served by a Cloudflare Worker. The worker also hosts the relay behind **Receive from PC**, which only forwards data between the two pages and stores nothing. To deploy, build the web app, then run from the repository root:

```sh
npx wrangler deploy
```

### Layout

| Package | What it contains |
| --- | --- |
| [`packages/rp-core`](packages/rp-core) | RP2040 and RP2350 emulation (Cortex-M0+ and M33 cores, peripherals, PIO, JIT); based on [rp2040js](https://github.com/wokwi/rp2040js) |
| [`packages/esp32p4`](packages/esp32p4) | ESP32-P4 emulation (RISC-V cores, peripherals, JIT) |
| [`packages/board`](packages/board) | The PicoCalc board: LCD, keyboard controller, SD card, audio, battery, core modules |
| [`packages/storage`](packages/storage) | FAT32 for the emulated SD card |
| [`packages/web`](packages/web) | The web app: page, emulation worker, SD card manager, send page, PWA |
| [`worker`](worker) | Cloudflare Worker: static site and the file-transfer relay |

## License

PicoCalc is a product of ClockworkPi. This project is not affiliated with ClockworkPi. The RP2040 core in `packages/rp-core` comes from rp2040js and is MIT licensed. The firmware on the SD card belongs to its authors.
