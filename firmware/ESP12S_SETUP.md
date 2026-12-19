# Bare ESP-12S Hardware, Wiring & Flashing Guide

Yes — **the exact same `firmware/LG_ACRemote/` firmware works natively on a bare Ai-Thinker ESP-12S chip.**

Both the NodeMCU and the ESP-12S use the **ESP8266EX @ 80 MHz with 4 MB SPI Flash**. The only code difference between compiling for a NodeMCU vs. a bare ESP-12S (`Generic ESP8266 Module`) is that Arduino IDE does not define the NodeMCU `D5` macro on generic boards — `ac_injector.h` and `config.example.h` now use raw **`GPIO 14`** (which is the exact same physical silicon pin as NodeMCU `D5`), so the sketch compiles for both boards with zero duplicate code.

---

## 1. ESP-12S Pinout (Top View — Metal Shield Facing You, Antenna Up)

The ESP-12S has **16 castellated pads** and already includes **internal 12 kΩ pull-up resistors** on `EN`, `RST`, `GPIO0`, `GPIO2` and an **internal 12 kΩ pull-down** on `GPIO15` inside the RF shield (unlike older ESP-12E/12F chips).

```text
              ┌───────────────────────┐
              │   ╔═══╗   ╔═══╗       │
              │   ║   ╚═══╝   ╚═══    │  <-- PCB WiFi Antenna (keep clear of metal!)
              ├───────────────────────┤
        RST  ─┤ 1                  16 ├─ TXD0 (GPIO1)   [UART Flash TX]
        ADC  ─┤ 2                  15 ├─ RXD0 (GPIO3)   [UART Flash RX]
         EN  ─┤ 3                  14 ├─ GPIO5          (Optional alt inject pin)
     GPIO16  ─┤ 4    Ai-Thinker    13 ├─ GPIO4          (Optional alt inject pin)
  ★  GPIO14  ─┤ 5     ESP-12S      12 ├─ GPIO0          [Pull to GND ONLY to flash]
     GPIO12  ─┤ 6                  11 ├─ GPIO2          (Boot strap HIGH - leave open)
     GPIO13  ─┤ 7                  10 ├─ GPIO15         (Boot strap LOW  - leave open)
  ★ VCC 3.3V ─┤ 8                   9 ├─ GND  ★
              └───────────────────────┘
```

---

## 2. Connecting the ESP-12S to Your Air Conditioner

To replace your NodeMCU with the bare ESP-12S, here is the exact pin mapping:

| NodeMCU Connection (Old) | Bare ESP-12S Pad (New) | Notes |
| :--- | :--- | :--- |
| **`D5`** (AC Signal Injection) | **Pin 5 — `GPIO14`** | Exact same GPIO (`#define INJECT_PIN 14`). *(Tip: if soldering on the right edge is easier, you can use **Pin 13 (`GPIO4`)** or **Pin 14 (`GPIO5`)** and change `#define INJECT_PIN` in `config.h`.)* |
| **`GND`** | **Pin 9 — `GND`** | Must share common ground with the AC control/IR board and your 3.3V regulator. |
| **`VIN` / `5V` USB** | **3.3V Regulator → Pin 8 (`VCC`)** | **CRITICAL: NEVER connect 5V directly to ESP-12S `VCC`!** The NodeMCU had an onboard 5V→3.3V regulator; a bare ESP-12S accepts **3.0V – 3.6V ONLY** (3.3V nominal). |

### Recommended Permanent Power & Noise-Immunity Circuit Inside the AC
Air conditioners have blower motors and compressor relays that create electrical noise, and the ESP8266 draws **~300–400 mA brief current spikes** during WiFi transmission:

```text
AC 5V Rail (e.g. from IR Display Board)
   │
   ├───[ 10 µF ]─── GND
   ▼
┌──────────────────────┐
│ 3.3V LDO Regulator   │  (e.g. AMS1117-3.3, HT7333-A, MCP1700-3302E, or AP2112K-3.3)
└──────────┬───────────┘
           │  3.3V Regulated Output
           ├───[ 100 nF ceramic ]────── GND   (place right next to ESP-12S Pin 8 & Pin 9!)
           ├───[ 220 µF – 470 µF ]───── GND   (prevents WiFi TX brownout reboots!)
           ├───[ 10 kΩ ]───────────────► ESP-12S Pin 3 (EN)   (extra EMI immunity)
           ├───[ 10 kΩ ]───────────────► ESP-12S Pin 1 (RST)  (extra EMI immunity)
           └───────────────────────────► ESP-12S Pin 8 (VCC)

ESP-12S Pin 5 (GPIO14) ────────────────► AC Signal Injection Line (same wire previously on NodeMCU D5)
ESP-12S Pin 9 (GND)    ────────────────► AC Signal Ground (same GND previously on NodeMCU GND)
```

> **Important Pins to Leave Disconnected Inside the AC:**
> - **Do NOT** use `GPIO0` (Pin 12), `GPIO2` (Pin 11), or `GPIO15` (Pin 10) for AC signal injection. Those are boot-strapping pins — if the AC's circuit pulls them high or low during a power outage recovery, the ESP-12S will get stuck in bootloader mode and refuse to boot. `GPIO14` (Pin 5), `GPIO4` (Pin 13), and `GPIO5` (Pin 14) have zero boot restrictions.
> - Keep the ESP-12S **PCB antenna** sticking away from metal shielding/copper pipes inside the indoor AC unit so WiFi RSSI stays strong.

---

## 3. First-Time Flashing via USB-to-TTL Adapter

A bare ESP-12S has no USB port, so you flash it **once** on your desk using a **3.3V USB-to-TTL Serial Adapter** (FT232RL, CP2102, or CH340G set to **3.3V jumper**). After this first flash, **ArduinoOTA** is active so all future updates happen wirelessly over WiFi!

### Desk Flashing Wiring

| USB-to-TTL Adapter (**3.3V Mode!**) | ESP-12S Pin | Notes |
| :--- | :--- | :--- |
| **`TX`** | **Pin 15 — `RXD0`** | Crossed (`TX → RX`) |
| **`RX`** | **Pin 16 — `TXD0`** | Crossed (`RX → TX`) |
| **`GND`** | **Pin 9 — `GND`** | Common ground with external 3.3V supply |
| **External `3.3V` Regulator** | **Pin 8 (`VCC`) & Pin 3 (`EN`)** | *(Most FTDI chip built-in 3.3V pins only supply 50 mA, which crashes during flash/WiFi boot — power `VCC` from a dedicated 3.3V LDO powered from the USB 5V pin!)* |
| **Flash jumper / button to `GND`** | **Pin 12 — `GPIO0`** | Hold `GPIO0` connected to `GND` while powering on (or while tapping `RST` Pin 1 to `GND`) to enter UART Flash Mode |

### Step-by-Step Upload Procedure in Arduino IDE

1. Copy `firmware/LG_ACRemote/config.example.h` → `firmware/LG_ACRemote/config.h` and fill in your WiFi, Vercel `WS_HOST`, and `DEVICE_SECRET_KEY`.
2. Open `firmware/LG_ACRemote/LG_ACRemote.ino` in Arduino IDE.
3. Configure **Tools** menu for the bare ESP-12S:
   - **Board**: `Generic ESP8266 Module`
   - **CPU Frequency**: **`80 MHz`** *(Keep at 80 MHz! `TIMING_OFFSET 1.575` in `ac_injector.h` is calibrated for 80 MHz.)*
   - **Flash Size**: `4MB (FS:none OTA:~1019KB)` *(or `4MB (FS:1MB OTA:~1019KB)` — OTA partition is required for wireless updates)*
   - **Flash Mode**: `DOUT (compatible)` *(or `DIO`)*
   - **Reset Method**: `no dtr (aka ck)` if putting into flash mode manually
   - **Upload Speed**: `115200`
4. **Enter Bootloader Mode**:
   - Connect **Pin 12 (`GPIO0`)** to **`GND`**.
   - Briefly tap **Pin 1 (`RST`)** to **`GND`** and release (or power-cycle 3.3V) while `GPIO0` is still grounded.
   - Click **Upload** in Arduino IDE.
5. **Boot Normally**:
   - Once upload reaches `100%`, **disconnect `GPIO0` from `GND`** and tap `RST` to `GND` (or power-cycle).
   - Open **Serial Monitor (`115200` baud)** — you will see `[WiFi] Connected` and `[WS] Connected to <your-app>.vercel.app/ws`.
6. Solder/install the flashed ESP-12S + 3.3V regulator inside your AC. Any future firmware tweaks can now be flashed over WiFi via **Tools → Port → `lg-ac-remote` (Network Port)**!
