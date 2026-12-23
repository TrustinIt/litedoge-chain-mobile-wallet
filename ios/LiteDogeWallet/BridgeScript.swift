/// JavaScript injected at document start. It defines the same window.LiteDogeApp and
/// window.LiteDogeNative objects as the Android Java bridges, and forwards calls to the
/// "litedogeApp" and "litedogeTcp" script message handlers.
enum BridgeScript {
    static func app(capabilitiesJSON: String, biometricEnabled: Bool) -> String {
        return """
        (function () {
          if (window.LiteDogeApp) return;
          var caps = \(capabilitiesJSON);
          var bioEnabled = \(biometricEnabled ? "true" : "false");
          var pendingBio = null;
          function post(method, args) {
            try { window.webkit.messageHandlers.litedogeApp.postMessage({ method: method, args: args || [] }); } catch (e) {}
          }
          function failBio(type, message) {
            pendingBio = null;
            try { window.__litedogeApp && window.__litedogeApp.onEvent(type, JSON.stringify({ ok: false, error: message })); } catch (e) {}
          }
          window.__litedogeSetBioEnabled = function (ok) { bioEnabled = !!ok; pendingBio = null; };
          window.__litedogeClearBioPending = function () { pendingBio = null; };
          window.LiteDogeApp = {
            getCapabilities: function () { return JSON.stringify(caps); },
            biometricAvailable: function () { return !!caps.biometric; },
            biometricIsEnabled: function () { return bioEnabled; },
            biometricEnable: function (password) {
              if (pendingBio) { failBio('biometric-enabled', 'A Face ID or Touch ID prompt is already open. Finish it or try again.'); return; }
              pendingBio = 'biometric-enabled';
              post('biometricEnable', [String(password == null ? '' : password)]);
            },
            biometricUnlock: function () {
              if (pendingBio) { failBio('biometric-unlock', 'A Face ID or Touch ID prompt is already open. Finish it or try again.'); return; }
              pendingBio = 'biometric-unlock';
              post('biometricUnlock', []);
            },
            biometricDisable: function () { bioEnabled = false; post('biometricDisable', []); },
            startBackgroundSync: function () { post('startBackgroundSync', []); },
            stopBackgroundSync: function () { post('stopBackgroundSync', []); },
            requestNotificationPermission: function () { post('requestNotificationPermission', []); },
            notify: function (title, body) { post('notify', [String(title || ''), String(body || '')]); },
            shareText: function (filename, text) { post('shareText', [String(filename || ''), String(text || '')]); },
            openUrl: function (url) { post('openUrl', [String(url || '')]); },
            setSecureScreen: function (enabled) { post('setSecureScreen', [!!enabled]); },
            httpGet: function (type, url) { post('httpGet', [String(type || ''), String(url || '')]); }
          };
        })();
        """
    }

    static func tcp() -> String {
        return """
        (function () {
          if (window.LiteDogeNative) return;
          var open = {};
          window.__litedogeTcpOpen = open;
          window.__litedogeTcpMark = function (id, event) {
            if (event === 'connected' || event === 'data') { open[String(id)] = true; }
            else if (event === 'error' || event === 'closed') { delete open[String(id)]; }
          };
          function post(method, args) {
            try { window.webkit.messageHandlers.litedogeTcp.postMessage({ method: method, args: args || [] }); } catch (e) {}
          }
          window.LiteDogeNative = {
            tcpConnect: function (id, host, port) { post('tcpConnect', [String(id), String(host || ''), Number(port) || 0]); },
            tcpWrite: function (id, base64) {
              if (!open[String(id)]) return false;
              post('tcpWrite', [String(id), String(base64 || '')]);
              return true;
            },
            tcpClose: function (id) { delete open[String(id)]; post('tcpClose', [String(id)]); }
          };
        })();
        """
    }
}
