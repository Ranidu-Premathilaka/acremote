#ifndef CLOUD_PROBE_H
#define CLOUD_PROBE_H

#include <Arduino.h>

extern "C" {
#include <lwip/dns.h>
#include <lwip/ip_addr.h>
#include <lwip/tcp.h>
}

// Zero-heap, non-blocking lwIP DNS + TCP reachability probe for ESP8266.
// Ensures cooperative loop() (local HTTP server, mDNS, OTA) never stalls on
// blocking WiFi.hostByName() / WiFiClient::connect() when WAN is unavailable.
class CloudProbe {
public:
    enum Status : uint8_t {
        PROBE_IDLE = 0,
        PROBE_PENDING,
        PROBE_REACHABLE,
        PROBE_FAILED
    };

    ~CloudProbe() {
        reset();
    }

    bool start(
        const char* host,
        uint16_t port,
        uint32_t dnsTimeoutMs = 2500UL,
        uint32_t tcpTimeoutMs = 2000UL
    ) {
        reset();

        if (!host || host[0] == '\0' || port == 0) {
            return false;
        }

        _port = port;
        _dnsTimeoutMs = dnsTimeoutMs;
        _tcpTimeoutMs = tcpTimeoutMs;

        // Fast path for IP-literal WS_HOST (e.g. local LAN testing)
        if (ipaddr_aton(host, &_resolvedAddr) != 0) {
            return startTcpProbe();
        }

        _dnsGen++;
        if (_dnsGen == 0) {
            _dnsGen = 1;
        }
        s_active = this;
        _dnsResult = RES_PENDING;

        err_t err = dns_gethostbyname(
            host,
            &_resolvedAddr,
            &CloudProbe::onDnsFound,
            reinterpret_cast<void*>(static_cast<uintptr_t>(_dnsGen))
        );

        if (err == ERR_OK) {
            s_active = nullptr;
            _dnsResult = RES_OK;
            return startTcpProbe();
        }
        if (err == ERR_INPROGRESS) {
            _stage = STAGE_DNS;
            _stageStartMs = millis();
            return true;
        }

        s_active = nullptr;
        _dnsResult = RES_NONE;
        return false;
    }

    Status poll() {
        if (_stage == STAGE_DNS) {
            if (_dnsResult == RES_OK) {
                s_active = nullptr;
                if (startTcpProbe()) {
                    return PROBE_PENDING;
                }
                reset();
                return PROBE_FAILED;
            }
            if (_dnsResult == RES_FAIL || (millis() - _stageStartMs) >= _dnsTimeoutMs) {
                reset();
                return PROBE_FAILED;
            }
            return PROBE_PENDING;
        }

        if (_stage == STAGE_TCP) {
            if (_tcpResult == RES_OK) {
                reset();
                return PROBE_REACHABLE;
            }
            if (_tcpResult == RES_FAIL || (millis() - _stageStartMs) >= _tcpTimeoutMs) {
                reset();
                return PROBE_FAILED;
            }
            return PROBE_PENDING;
        }

        return PROBE_IDLE;
    }

    void reset() {
        _dnsGen++;
        if (s_active == this) {
            s_active = nullptr;
        }
        abortTcp();
        _stage = STAGE_IDLE;
        _dnsResult = RES_NONE;
        _tcpResult = RES_NONE;
        _stageStartMs = 0;
    }

private:
    enum Stage : uint8_t {
        STAGE_IDLE = 0,
        STAGE_DNS,
        STAGE_TCP
    };

    enum AsyncResult : uint8_t {
        RES_NONE = 0,
        RES_PENDING,
        RES_OK,
        RES_FAIL
    };

    bool startTcpProbe() {
        abortTcp();

        _pcb = tcp_new();
        if (!_pcb) {
            return false;
        }

        _tcpResult = RES_PENDING;
        tcp_arg(_pcb, this);
        tcp_err(_pcb, &CloudProbe::onTcpError);

        err_t err = tcp_connect(_pcb, &_resolvedAddr, _port, &CloudProbe::onTcpConnected);
        if (err != ERR_OK) {
            abortTcp();
            _tcpResult = RES_NONE;
            return false;
        }

        _stage = STAGE_TCP;
        _stageStartMs = millis();
        return true;
    }

    void abortTcp() {
        if (_pcb != nullptr) {
            struct tcp_pcb* p = _pcb;
            _pcb = nullptr;
            tcp_arg(p, nullptr);
            tcp_err(p, nullptr);
            tcp_abort(p);
        }
    }

    static void onDnsFound(const char* /*name*/, const ip_addr_t* ipaddr, void* arg) {
        CloudProbe* self = s_active;
        if (!self || self->_stage != STAGE_DNS) {
            return;
        }
        uint32_t gen = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(arg));
        if (gen != self->_dnsGen) {
            return;
        }

        if (ipaddr && !ip_addr_isany(ipaddr)) {
            self->_resolvedAddr = *ipaddr;
            self->_dnsResult = RES_OK;
        } else {
            self->_dnsResult = RES_FAIL;
        }
    }

    static err_t onTcpConnected(void* arg, struct tcp_pcb* tpcb, err_t err) {
        CloudProbe* self = static_cast<CloudProbe*>(arg);
        tcp_arg(tpcb, nullptr);
        tcp_err(tpcb, nullptr);

        err_t closeErr = tcp_close(tpcb);
        if (closeErr != ERR_OK) {
            tcp_abort(tpcb);
        }

        if (self && self->_pcb == tpcb) {
            self->_pcb = nullptr;
            self->_tcpResult = (err == ERR_OK) ? RES_OK : RES_FAIL;
        }

        return (closeErr != ERR_OK) ? ERR_ABRT : ERR_OK;
    }

    static void onTcpError(void* arg, err_t /*err*/) {
        // lwIP has already freed the PCB before invoking tcp_err — do not close/abort it.
        CloudProbe* self = static_cast<CloudProbe*>(arg);
        if (self) {
            self->_pcb = nullptr;
            self->_tcpResult = RES_FAIL;
        }
    }

    inline static CloudProbe* s_active = nullptr;

    struct tcp_pcb* _pcb = nullptr;
    ip_addr_t _resolvedAddr = {};
    uint16_t _port = 0;
    uint32_t _dnsTimeoutMs = 2500UL;
    uint32_t _tcpTimeoutMs = 2000UL;
    uint32_t _stageStartMs = 0;
    uint32_t _dnsGen = 0;
    volatile Stage _stage = STAGE_IDLE;
    volatile AsyncResult _dnsResult = RES_NONE;
    volatile AsyncResult _tcpResult = RES_NONE;
};

#endif // CLOUD_PROBE_H
