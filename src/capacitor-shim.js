/* Capacitor 原生环境适配层
   在 APK 中用 @capacitor/geolocation 插件接管 navigator.geolocation，
   使 app.js 无需改动即可调用设备真实 GPS（离线可用）。
   桌面 / 浏览器环境检测不到 Capacitor 时自动跳过，零影响。 */
(function () {
  'use strict';
  var cap = window.Capacitor;
  var geo = cap && cap.Plugins && cap.Plugins.Geolocation;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform() || !geo) return;

  function toPos(p) {
    var c = p.coords;
    return {
      coords: {
        latitude: c.latitude, longitude: c.longitude,
        accuracy: c.accuracy, altitude: c.altitude,
        altitudeAccuracy: c.altitudeAccuracy, heading: c.heading,
        speed: c.speed
      },
      timestamp: p.timestamp
    };
  }

  var watches = {};
  var nextId = 1;

  navigator.geolocation = {
    watchPosition: function (success, error, options) {
      var id = nextId++;
      geo.watchPosition({
        enableHighAccuracy: options && options.enableHighAccuracy !== false,
        timeout: options && options.timeout ? options.timeout : 15000,
        maximumAge: options && options.maximumAge != null ? options.maximumAge : 2000
      }, function (pos, err) {
        if (pos) success(toPos(pos));
        else if (error && err) error({ code: err.code || 2, message: err.message || '' });
      }).then(function (handle) { watches[id] = handle; }).catch(function (e) {
        if (error) error({ code: 2, message: String(e) });
      });
      return id;
    },
    clearWatch: function (id) {
      var h = watches[id];
      if (h) { geo.clearWatch({ id: h.id }).catch(function () {}); delete watches[id]; }
    },
    getCurrentPosition: function (success, error, options) {
      geo.getCurrentPosition({
        enableHighAccuracy: options && options.enableHighAccuracy !== false,
        timeout: options && options.timeout ? options.timeout : 15000,
        maximumAge: options && options.maximumAge != null ? options.maximumAge : 2000
      }).then(function (pos) { success(toPos(pos)); }).catch(function (e) {
        if (error) error({ code: 2, message: String(e) });
      });
    }
  };

  document.addEventListener('deviceready', function () {}, false);
})();
