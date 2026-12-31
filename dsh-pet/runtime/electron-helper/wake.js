/**
 * 桌面小窗的语音唤醒：常驻采音 → 宿主 KWS → 命中后进入持续对话。
 *
 * 对话流程：唤醒 → 宠物回应（配了语音播报就念出来，否则弹文字气泡）→ 循环聆听（断句 → 识别 → 直接 /chat 发送
 * → 回复播完后继续听）→ 用户说出结束词（默认「退下吧」）就回应结束语并退出对话；等开口超时也退出。
 * 全程不弹对话窗、不出现输入框；回复由宿主写 say 叶子，气泡/语音/配图走现有链路。
 * 只服务本窗口承载的那一只宠物（renderer 启动时创建，重建前 stop）。纯逻辑来自 shared-core（window.PetShared）。
 * 依赖 constants.js 的全局（S / BASE / CONFIG），在 events.js 之后、renderer.js 之前加载。
 * @module dsh-pet/runtime/electron-helper/wake
 */
'use strict';

window.PetWake = (function () {
  var KWS_CHUNK_SAMPLES = 2560; // 160ms @16k
  var INITIAL_NOISE = 0.006;
  var VOICE_GRACE_MS = 1500; // 应答/回复后等语音事件开始的宽限
  var VOICE_MAX_WAIT_MS = 30000;

  function newSessionId() {
    return 'wake-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function concatPcm(frames) {
    var total = 0;
    for (var i = 0; i < frames.length; i++) total += frames[i].length;
    var out = new Int16Array(total);
    var offset = 0;
    for (var j = 0; j < frames.length; j++) {
      out.set(frames[j], offset);
      offset += frames[j].length;
    }
    return out;
  }

  function startCapture(onFrame) {
    return navigator.mediaDevices
      .getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      .then(function (stream) {
        var ctx = new AudioContext({ sampleRate: 16000 });
        var source = ctx.createMediaStreamSource(stream);
        var processor = ctx.createScriptProcessor(1024, 1, 1);
        var closed = false;
        processor.onaudioprocess = function (event) {
          if (closed) return;
          var samples = event.inputBuffer.getChannelData(0);
          var pcm = S.floatToPcm16(samples);
          onFrame(pcm, S.peakOf(pcm));
        };
        source.connect(processor);
        processor.connect(ctx.destination);
        try {
          void ctx.resume();
        } catch (e) {
          /* 浏览器可能要求用户手势，影响不大 */
        }
        return {
          stop: function () {
            if (closed) return;
            closed = true;
            processor.onaudioprocess = null;
            try {
              source.disconnect();
              processor.disconnect();
            } catch (e) {
              /* 已经断开 */
            }
            for (var i = 0; i < stream.getTracks().length; i++) stream.getTracks()[i].stop();
            void ctx.close();
          },
        };
      });
  }

  function firstName(v) {
    if (typeof v === 'string' && v !== '') return v;
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) if (typeof v[i] === 'string' && v[i] !== '') return v[i];
    }
    return null;
  }

  /**
   * 启动唤醒。
   * @param pet - 本窗口的宠物配置（拍平后的实例）
   * @param sprite - 对应的 PetSprite
   * @param cfg - 归一后的 wake 配置（renderer.js 传入）
   */
  function start(pet, sprite, cfg) {
    if (!cfg || cfg.enabled !== true) return { stop: function () {}, arm: function () {} };
    var disposed = false;
    var capture = null;
    var session = null;
    var busy = false;
    /** 是否处于一次持续对话中（从唤醒应答到结束词/超时）。 */
    var conversing = false;
    var cooldownUntil = 0;
    /** 监听窗口的截止时刻（ms）：点击宠物开始监听；到期没听到唤醒词就自动停止。 */
    var armedUntil = 0;
    var starting = false;
    var voiceSpeaking = false;
    var sessionId = newSessionId();
    var kwsPending = [];
    var kwsPendingSamples = 0;
    var kwsSending = false;

    var log = function (m) {
      console.log('[dsh-pet] 桌面语音唤醒 ' + m);
    };
    var warn = function (m) {
      console.warn('[dsh-pet] 桌面语音唤醒 ' + m);
    };

    function clearKwsPending() {
      kwsPending = [];
      kwsPendingSamples = 0;
    }
    function takeChunk(n) {
      if (kwsPendingSamples < n) return null;
      var out = new Int16Array(n);
      var offset = 0;
      while (offset < n) {
        var head = kwsPending[0];
        if (!head) return null;
        var need = n - offset;
        if (head.length <= need) {
          out.set(head, offset);
          offset += head.length;
          kwsPending.shift();
        } else {
          out.set(head.subarray(0, need), offset);
          kwsPending[0] = head.slice(need);
          offset += need;
        }
      }
      kwsPendingSamples -= n;
      return out;
    }

    function shouldKws() {
      return (
        !disposed &&
        capture !== null &&
        session === null &&
        !busy &&
        !conversing &&
        !voiceSpeaking &&
        Date.now() < armedUntil &&
        Date.now() >= cooldownUntil &&
        sprite.chatOpen !== true
      );
    }

    function listenAnimName() {
      var events = (sprite.animations && sprite.animations.events) || {};
      var fromListen = Array.isArray(events.listen) && events.listen.length > 0 ? firstName(events.listen[0]) : null;
      if (fromListen) return fromListen;
      var waiting =
        Array.isArray(events.workStatus) && events.workStatus[3] !== undefined ? firstName(events.workStatus[3]) : null;
      if (waiting) return waiting;
      return sprite.animations && sprite.animations.idle && sprite.animations.idle[0]
        ? sprite.animations.idle[0]
        : null;
    }

    function setListening(on) {
      if (on) {
        if (sprite.wakeListening) return;
        sprite.wakeListening = true;
        var name = listenAnimName();
        sprite.wakeListenAnim = name;
        try {
          sprite.stopMove();
        } catch (e) {
          /* 忽略 */
        }
        if (name) {
          sprite.switchTo(name, false);
          log('聆听动画 -> [' + name + ']');
        }
      } else {
        if (!sprite.wakeListening) return;
        sprite.wakeListening = false;
        sprite.wakeListenAnim = null;
        try {
          sprite.playIdle();
        } catch (e) {
          /* 忽略 */
        }
      }
    }

    /** 写应答/结束语：宿主据此弹气泡，配了 voiceEnabled 就念出来（surface=desktop）。 */
    function postAck(kind) {
      return fetch(BASE + '/wake/ack?pet=' + encodeURIComponent(pet.id) + '&surface=desktop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: kind }),
      })
        .then(function (r) {
          return r.json().catch(function () {
            return null;
          });
        })
        .then(function (body) {
          if (!body || body.ok !== true) warn('应答写入失败 kind=' + kind + ' reason=' + String(body && body.reason));
        })
        .catch(function (e) {
          warn('应答写入异常：' + (e && e.message ? e.message : String(e)));
        });
    }

    /** 等宠物把这一句念完（配了 TTS 时）；没有语音事件则宽限后返回，不无限等。 */
    function waitVoiceDone() {
      var started = Date.now();
      var seen = voiceSpeaking;
      function tick() {
        if (disposed) return Promise.resolve();
        if (voiceSpeaking) {
          seen = true;
          if (Date.now() - started > VOICE_MAX_WAIT_MS) return Promise.resolve();
          return sleep(80).then(tick);
        }
        if (seen) {
          return sleep(260).then(function () {
            return voiceSpeaking ? tick() : undefined;
          });
        }
        if (Date.now() - started > VOICE_GRACE_MS) return Promise.resolve();
        return sleep(80).then(tick);
      }
      return tick();
    }

    /** 静默退出对话（超时/识别失败等）：回冷却并重新等待唤醒词。 */
    function endConversation() {
      conversing = false;
      busy = false;
      if (session !== null) {
        var h = session;
        session = null;
        h.handleListen(false);
      }
      cooldownUntil = Date.now() + cfg.cooldownMs;
      // 对话结束即停止监听：释放麦克风并清掉监听窗口，下次要再点击宠物才会重新开启。
      armedUntil = 0;
      if (capture !== null) {
        capture.stop();
        capture = null;
      }
      clearKwsPending();
      log('退出对话模式');
    }

    /** 开始一轮聆听：切聆听动画，等用户开口。 */
    function startListenTurn() {
      if (disposed || !conversing || session !== null) return;
      session = {
        handleListen: setListening,
        frames: [],
        startedAt: performance.now(),
        speechStarted: false,
        voicedMs: 0,
        lastVoiceAt: 0,
        noiseFloor: INITIAL_NOISE,
      };
      setListening(true);
      log('开始聆听');
    }

    /** 结束一轮聆听：识别；结束词 → 回应并退出；否则发给宠物，回复播完后再听。 */
    function finishSession(reason) {
      var s = session;
      if (s === null) return Promise.resolve();
      session = null;
      setListening(false);
      var enough = s.speechStarted && s.voicedMs >= cfg.minSpeechMs;
      log('聆听结束 reason=' + reason + ' voiceMs=' + Math.round(s.voicedMs));
      if (!enough) {
        endConversation();
        return Promise.resolve();
      }
      busy = true;
      var all = concatPcm(s.frames);
      return S.hearAudio(BASE + '/voice/hear', S.toBase64(S.encodeWave(all, 16000)))
        .then(function (heard) {
          if (!heard.ok) {
            warn('语音识别失败 reason=' + heard.reason + (heard.message ? ' ' + heard.message : ''));
            return false;
          }
          var text = S.stripWakePhrase(heard.text, cfg.phrase);
          if (text === '') {
            log('识别结果为空或只有唤醒词，不发送');
            return false;
          }
          log('听到：' + text);
          if (S.isWakeEndPhrase(text, cfg.endPhrases)) {
            log('命中结束词 → 结束对话');
            return postAck('bye')
              .then(waitVoiceDone)
              .then(function () {
                return 'bye';
              });
          }
          log('自动发送：' + text);
          return fetch(BASE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=desktop', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: text }),
          })
            .then(function (r) {
              return r.json().catch(function () {
                return null;
              });
            })
            .then(function (body) {
              if (!body || body.ok !== true) {
                warn('自动发送失败 reason=' + String(body && body.reason));
                return false;
              }
              // 等回复语音播完再继续听，避免把宠物自己的话录进去。
              return waitVoiceDone().then(function () {
                return 'chat';
              });
            });
        })
        .catch(function (e) {
          warn('对话处理异常：' + (e && e.message ? e.message : String(e)));
          return false;
        })
        .then(function (outcome) {
          if (outcome === 'bye') {
            endConversation();
            return;
          }
          if (!outcome || !conversing || disposed) {
            endConversation();
            return;
          }
          busy = false;
          startListenTurn();
        });
    }

    /** 聆听中的一帧：能量 VAD 判断开头/结尾与超时。 */
    function onListenFrame(pcm, peak) {
      var s = session;
      if (s === null) return;
      s.frames.push(pcm);
      var now = performance.now();
      var elapsed = now - s.startedAt;
      var threshold = Math.max(0.018, s.noiseFloor * 5);
      var frameMs = (pcm.length / 16000) * 1000;
      if (!s.speechStarted) {
        if (peak > threshold) {
          s.speechStarted = true;
          s.voicedMs = frameMs;
          s.lastVoiceAt = now;
        } else {
          s.noiseFloor = Math.min(0.1, Math.max(0.001, s.noiseFloor * 0.9 + peak * 0.1));
        }
        if (!s.speechStarted && elapsed >= cfg.conversationIdleMs) {
          void finishSession('idle');
          return;
        }
      } else if (peak > threshold) {
        s.voicedMs += frameMs;
        s.lastVoiceAt = now;
      }
      if (elapsed >= cfg.maxListenMs) {
        void finishSession('timeout');
        return;
      }
      if (s.speechStarted && now - s.lastVoiceAt >= cfg.silenceMs) void finishSession('silence');
    }

    /** 唤醒命中：进入对话 → 先回应（语音或气泡）→ 再开始聆听。 */
    function onWakeHit(keyword) {
      if (disposed || session !== null || busy || conversing) return;
      if (sprite.sleeping) {
        if (cfg.wakeFromSleep !== true) return;
        // 睡着时先叫醒（清本地睡态 + 通知宿主）；宿主 /chat 的睡觉闸门需要它醒着。
        sprite.sleeping = false;
        sprite.sleepSet = null;
        sprite.sleepPhase = null;
        sprite.stopMove();
        if (typeof S.postAction === 'function') {
          void S.postAction(BASE + '/wake?pet=' + encodeURIComponent(pet.id));
        }
      }
      conversing = true;
      busy = true;
      armedUntil = 0; // 唤醒词已命中：监听窗口结束（采集保留给对话聆听）
      clearKwsPending();
      log('唤醒命中 keyword=' + keyword + ' -> 应答并进入对话');
      postAck('greeting')
        .then(waitVoiceDone)
        .then(function () {
          if (disposed || !conversing) {
            busy = false;
            return;
          }
          busy = false;
          startListenTurn();
        });
    }

    function sendChunk(chunk) {
      var bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      return fetch(
        BASE + '/wake/audio?session=' + encodeURIComponent(sessionId) + '&pet=' + encodeURIComponent(pet.id),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pcm: S.toBase64(bytes) }),
        },
      )
        .then(function (res) {
          return res.json().catch(function () {
            return null;
          });
        })
        .then(function (body) {
          if (body && body.ok === true) {
            if (body.hit === true) onWakeHit(typeof body.keyword === 'string' ? body.keyword : '');
            return;
          }
          if (body && body.ok === false) {
            var reason = String(body.reason || '');
            // 模型还没下载完（网页端正在下载）：停 3 秒再试，别刷日志。
            if (reason === 'wake-model-missing') cooldownUntil = Date.now() + 3000;
            else warn('唤醒音频上报失败 reason=' + reason + (body.message ? ' ' + String(body.message) : ''));
          }
        })
        .catch(function (e) {
          warn('唤醒音频上报异常：' + (e && e.message ? e.message : String(e)));
        });
    }

    function drainKws() {
      if (kwsSending) return;
      kwsSending = true;
      function next() {
        if (!shouldKws() || kwsPendingSamples < KWS_CHUNK_SAMPLES) {
          kwsSending = false;
          if (!shouldKws()) clearKwsPending();
          return;
        }
        var chunk = takeChunk(KWS_CHUNK_SAMPLES);
        if (!chunk) {
          kwsSending = false;
          return;
        }
        sendChunk(chunk).then(next);
      }
      next();
    }

    function onFrame(pcm, peak) {
      if (disposed) return;
      if (session !== null) {
        onListenFrame(pcm, peak);
        return;
      }
      if (!shouldKws()) {
        if (kwsPendingSamples > 0) clearKwsPending();
        return;
      }
      kwsPending.push(pcm);
      kwsPendingSamples += pcm.length;
      if (kwsPendingSamples >= KWS_CHUNK_SAMPLES) drainKws();
    }

    var offVoice =
      typeof S.subscribeVoiceUtterance === 'function'
        ? S.subscribeVoiceUtterance(function (event) {
            voiceSpeaking = event.kind === 'start';
            if (voiceSpeaking) clearKwsPending();
          })
        : function () {};

    function isArmed() {
      return armedUntil > Date.now();
    }

    /** 启动采集（只在监听窗口内；拿授权期间窗口过期则立即释放）。 */
    function beginCapture() {
      if (disposed || capture !== null || starting) return;
      starting = true;
      startCapture(onFrame)
        .then(function (handle) {
          starting = false;
          if (disposed || !isArmed()) {
            handle.stop();
            return;
          }
          capture = handle;
          log('监听中（' + Math.round(cfg.armTimeoutMs / 1000) + 's 窗口，说唤醒词即可）');
        })
        .catch(function (e) {
          starting = false;
          warn('麦克风不可用：' + (e && e.message ? e.message : String(e)));
        });
    }

    /** 开始（或延长）监听窗口：点击宠物触发。 */
    function arm() {
      if (disposed) return;
      if (conversing || busy) return;
      armedUntil = Date.now() + cfg.armTimeoutMs;
      clearKwsPending();
      log('开始监听（' + Math.round(cfg.armTimeoutMs / 1000) + 's 内说唤醒词）');
      beginCapture();
    }

    var tickTimer = setInterval(function () {
      // 监听窗口到期：没等到唤醒词就自动停止采集（释放麦克风），等用户再次点击宠物。
      if (armedUntil > 0 && Date.now() >= armedUntil && session === null && !conversing) {
        armedUntil = 0;
        if (capture !== null) {
          capture.stop();
          capture = null;
        }
        clearKwsPending();
        log('监听窗口结束（超时），已停止监听');
      }
    }, 500);

    return {
      arm: arm,
      stop: function () {
        if (disposed) return;
        disposed = true;
        clearInterval(tickTimer);
        offVoice();
        if (capture !== null) capture.stop();
        capture = null;
        conversing = false;
        busy = false;
        if (session !== null) {
          session = null;
          setListening(false);
        }
        if (sprite.wakeListening) setListening(false);
        clearKwsPending();
        fetch(BASE + '/wake/session/close?session=' + encodeURIComponent(sessionId), { method: 'POST' }).catch(
          function () {},
        );
      },
    };
  }

  return { start: start };
})();
