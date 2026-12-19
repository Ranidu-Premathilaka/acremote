# ============================================================================
# Minimal CLI Build, USB Flash & Wireless ArduinoOTA Makefile (arduino-cli)
# Supports both NodeMCU 1.0 and bare Ai-Thinker ESP-12S (4MB Flash @ 80 MHz)
# ============================================================================

SKETCH_DIR   := LG_ACRemote
BUILD_ROOT   := build

# Board FQBNs (80 MHz CPU preserves TIMING_OFFSET 1.575 pulse accuracy; 4M2M gives ~1MB OTA slot)
BAUD         ?= 115200
RESET        ?= ck
FQBN_NODEMCU := esp8266:esp8266:nodemcuv2:xtal=80,eesz=4M2M,baud=$(BAUD)
FQBN_ESP12S  := esp8266:esp8266:generic:xtal=80,eesz=4M2M,FlashMode=dout,ResetMethod=$(RESET),baud=$(BAUD)

# Auto-detect USB serial port on macOS/Linux if PORT is not passed explicitly
PORT ?= $(shell ls /dev/cu.*usb* /dev/cu.SLAB* /dev/cu.wch* /dev/ttyUSB* /dev/ttyACM* 2>/dev/null | head -n 1)

# Default ArduinoOTA target (matches OTA_HOSTNAME in config.example.h; override with HOST=192.168.1.x)
HOST     ?= lg-ac-remote.local
OTA_PORT ?= 8266
AUTH     ?=

# Locate bundled espota.py inside the installed esp8266 Arduino core
ESPOTA := $(shell ls -1 \
	"$(HOME)/Library/Arduino15/packages/esp8266/hardware/esp8266/"*/tools/espota.py \
	"$(HOME)/.arduino15/packages/esp8266/hardware/esp8266/"*/tools/espota.py \
	2>/dev/null | tail -n 1)

.PHONY: help check-config ports \
        compile-nodemcu compile-esp12s \
        flash-nodemcu flash-esp12s \
        ota-nodemcu ota-esp12s \
        monitor clean

help:
	@echo "ESP8266 AC Remote CLI Commands:"
	@echo "  make -C firmware ports                              List USB serial & mDNS OTA ports"
	@echo "  make -C firmware compile-nodemcu                    Compile for NodeMCU 1.0"
	@echo "  make -C firmware compile-esp12s                     Compile for bare ESP-12S"
	@echo "  make -C firmware flash-nodemcu [PORT=/dev/cu.xxx]   USB flash NodeMCU 1.0"
	@echo "  make -C firmware flash-esp12s  [PORT=/dev/cu.xxx]   USB-TTL flash bare ESP-12S"
	@echo "  make -C firmware ota-nodemcu   [HOST=192.168.1.x]   Wireless OTA flash NodeMCU"
	@echo "  make -C firmware ota-esp12s    [HOST=192.168.1.x]   Wireless OTA flash bare ESP-12S"
	@echo "  make -C firmware monitor       [PORT=/dev/cu.xxx]   Open 115200 baud Serial Monitor"
	@echo "  make -C firmware clean                              Remove local firmware build cache"

check-config:
	@if [ ! -f "$(SKETCH_DIR)/config.h" ]; then \
		echo "❌ Missing $(SKETCH_DIR)/config.h!"; \
		echo "   Run: cp firmware/$(SKETCH_DIR)/config.example.h firmware/$(SKETCH_DIR)/config.h"; \
		exit 1; \
	fi

check-port:
	@if [ -z "$(PORT)" ]; then \
		echo "❌ No USB serial port found. Plug in your board/adapter or pass PORT=/dev/cu.usbserial-XXXX"; \
		echo "   Tip: run 'make -C firmware ports' to see detected ports."; \
		exit 1; \
	fi

ports:
	arduino-cli board list

compile-nodemcu: check-config
	arduino-cli compile \
		--fqbn "$(FQBN_NODEMCU)" \
		--build-path "$(BUILD_ROOT)/nodemcu" \
		"$(SKETCH_DIR)"

compile-esp12s: check-config
	arduino-cli compile \
		--fqbn "$(FQBN_ESP12S)" \
		--build-path "$(BUILD_ROOT)/esp12s" \
		"$(SKETCH_DIR)"

flash-nodemcu: compile-nodemcu check-port
	@echo "🔌 Flashing NodeMCU over USB on $(PORT)..."
	arduino-cli upload \
		-p "$(PORT)" \
		--fqbn "$(FQBN_NODEMCU)" \
		--input-dir "$(BUILD_ROOT)/nodemcu" \
		"$(SKETCH_DIR)"

flash-esp12s: compile-esp12s check-port
	@echo "🔌 Flashing bare ESP-12S over USB-TTL on $(PORT) (ensure GPIO0 is held to GND at reset)..."
	arduino-cli upload \
		-p "$(PORT)" \
		--fqbn "$(FQBN_ESP12S)" \
		--input-dir "$(BUILD_ROOT)/esp12s" \
		"$(SKETCH_DIR)"

ota-nodemcu: compile-nodemcu
	@if [ -z "$(ESPOTA)" ]; then echo "❌ espota.py not found in esp8266 core"; exit 1; fi
	@echo "📡 Wireless ArduinoOTA upload (NodeMCU) -> $(HOST):$(OTA_PORT)..."
	python3 "$(ESPOTA)" -d -i "$(HOST)" -p "$(OTA_PORT)" \
		$(if $(AUTH),--auth="$(AUTH)",) \
		-f "$(BUILD_ROOT)/nodemcu/$(SKETCH_DIR).ino.bin"

ota-esp12s: compile-esp12s
	@if [ -z "$(ESPOTA)" ]; then echo "❌ espota.py not found in esp8266 core"; exit 1; fi
	@echo "📡 Wireless ArduinoOTA upload (ESP-12S) -> $(HOST):$(OTA_PORT)..."
	python3 "$(ESPOTA)" -d -i "$(HOST)" -p "$(OTA_PORT)" \
		$(if $(AUTH),--auth="$(AUTH)",) \
		-f "$(BUILD_ROOT)/esp12s/$(SKETCH_DIR).ino.bin"

monitor: check-port
	arduino-cli monitor -p "$(PORT)" -c baudrate=115200

clean:
	rm -rf "$(BUILD_ROOT)"
