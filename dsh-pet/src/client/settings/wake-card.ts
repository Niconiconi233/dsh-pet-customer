/**
 * 语音唤醒卡（全局）：开关、阈值、断句、冷却、睡着是否叫醒、模型下载与运行状态。
 *
 * 自包含：直接读写 `wake` 段（PUT /config 只带 pets + wake，其余字段由宿主透传保留），
 * 保存后把成品交给容器（petBridge.reload）让唤醒服务立刻应用新配置。
 * 运行状态（监听中/已暂停/无权限…）来自客户端唤醒服务的 status 订阅；模型状态来自宿主 /wake/status。
 * @module dsh-pet/src/client/settings/wake-card
 */
import type { FunctionComponent } from 'react';
import { ROUTE_PATH } from '../../shared/constants.ts';
import { normalizeWakeConfig, type WakeConfig } from '../../shared/wake.ts';
import { subscribeWakeStatus, type WakeStatusSnapshot } from '../wake/status.ts';
import { petBridge } from './bridge.ts';
import type { SettingsRuntime } from './runtime.ts';
import { makeUiKit } from './ui.ts';

/** 宿主 /wake/status 里本卡关心的字段。 */
interface HostWakeStatus {
  readonly model?: { readonly ready?: boolean; readonly downloading?: boolean; readonly error?: string };
  readonly engine?: string;
  readonly engineError?: string;
}

/** 状态阶段 → 文案键。 */
const PHASE_KEY: Readonly<Record<WakeStatusSnapshot['phase'], string>> = {
  disabled: 'wakePhaseDisabled',
  checking: 'wakePhaseChecking',
  downloading: 'wakePhaseDownloading',
  'model-missing': 'wakePhaseModelMissing',
  starting: 'wakePhaseStarting',
  listening: 'wakePhaseListening',
  standby: 'wakePhaseStandby',
  desktop: 'wakePhaseDesktop',
  paused: 'wakePhasePaused',
  'no-permission': 'wakePhaseNoPermission',
  error: 'wakePhaseError',
};

/**
 * 造语音唤醒卡。
 *
 * @param rt - 注入的 react 能力与翻译函数。
 * @returns 卡片组件。
 */
export function makeWakeCard(rt: SettingsRuntime): FunctionComponent {
  const { h, t, useState, useEffect, useRef, useCallback } = rt;
  const { cardHead } = makeUiKit({ h, t });

  return function WakeCard() {
    const [wake, setWake] = useState<WakeConfig>(normalizeWakeConfig(undefined));
    const [pets, setPets] = useState<unknown[] | null>(null);
    const [host, setHost] = useState<HostWakeStatus | null>(null);
    const [run, setRun] = useState<WakeStatusSnapshot>({ phase: 'disabled' });
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const wakeRef = useRef(wake);
    wakeRef.current = wake;
    const petsRef = useRef<unknown[] | null>(null);
    petsRef.current = pets;

    const refreshHost = useCallback(() => {
      void (async () => {
        try {
          const r = await fetch(ROUTE_PATH + '/wake/status', { cache: 'no-store' });
          const body = (await r.json().catch(() => null)) as HostWakeStatus | null;
          if (body !== null) setHost(body);
        } catch {
          /* 旧宿主没有这个端点：保持 null，卡片只显示本地状态 */
        }
      })();
    }, []);

    useEffect(() => {
      let alive = true;
      void (async () => {
        try {
          const r = await fetch(ROUTE_PATH + '/config', { cache: 'no-store' });
          const body = (await r.json().catch(() => null)) as Record<string, Record<string, unknown>> | null;
          if (!alive || body === null) return;
          const main = body.main;
          if (main !== undefined) {
            setWake(normalizeWakeConfig(main.wake));
            setPets(Array.isArray(main.pets) ? (main.pets as unknown[]) : null);
          }
        } catch {
          /* 读不到配置：保留默认值，用户改动时再报错 */
        }
      })();
      refreshHost();
      const off = subscribeWakeStatus((s) => setRun(s));
      return () => {
        alive = false;
        off();
      };
    }, [refreshHost]);

    // 模型下载期间低频刷新宿主状态。
    useEffect(() => {
      if (!wake.enabled && host?.model?.downloading !== true) return;
      const timer = setInterval(refreshHost, 2000);
      return () => clearInterval(timer);
    }, [wake.enabled, host?.model?.downloading, refreshHost]);

    /** 保存 wake 段：只提交 pets + wake，其余用户字段由宿主透传保留。 */
    const save = async (patch: Partial<WakeConfig>): Promise<void> => {
      const next = { ...wakeRef.current, ...patch };
      setBusy(true);
      setMsg('');
      try {
        const r = await fetch(ROUTE_PATH + '/config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pets: petsRef.current ?? [], wake: next }),
        });
        // 保存成功时响应体是成品聚合（顶层是 main 等条目名，没有 ok 字段）；失败才是 { ok:false, reason }。
        const body = (await r.json().catch(() => null)) as {
          ok?: unknown;
          reason?: unknown;
          main?: Record<string, unknown>;
        } | null;
        if (!body || body.ok === false || body.main === undefined || body.main === null) {
          setMsg(t('wakeSaveFailed') + (typeof body?.reason === 'string' ? '：' + body.reason : ''));
          return;
        }
        setWake(normalizeWakeConfig(next));
        setMsg(t('wakeSaved'));
        petBridge.reload(body as Record<string, Record<string, unknown>>);
        refreshHost();
      } catch {
        setMsg(t('wakeSaveFailed'));
      } finally {
        setBusy(false);
      }
    };

    const downloadModel = async (): Promise<void> => {
      setBusy(true);
      try {
        const r = await fetch(ROUTE_PATH + '/wake/model/download', { method: 'POST' });
        const body = (await r.json().catch(() => null)) as HostWakeStatus | null;
        if (body !== null) setHost(body);
      } catch {
        /* 下载失败会在状态里显示 */
      } finally {
        setBusy(false);
      }
    };

    const num = (label: string, key: keyof WakeConfig, step: number): unknown =>
      h('label', {
        className: 'dsh-pet-cfg__field',
        children: [
          h('span', { key: 'l', className: 'dsh-pet-cfg__flabel', children: t(label) }),
          h('input', {
            key: 'i',
            type: 'number',
            step,
            value: Number(wake[key]),
            disabled: busy,
            onChange: (e: { target: { value: string } }) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) void save({ [key]: n } as Partial<WakeConfig>);
            },
          }),
        ],
      });

    const textField = (label: string, key: 'greetingText' | 'byeText', value: string): unknown =>
      h('label', {
        className: 'dsh-pet-cfg__field',
        children: [
          h('span', { key: 'l', className: 'dsh-pet-cfg__flabel', children: t(label) }),
          h('input', {
            key: 'i',
            type: 'text',
            defaultValue: value,
            disabled: busy,
            onBlur: (e: { target: { value: string } }) => {
              const next = e.target.value.trim();
              if (next === value) return;
              if (next === '') {
                e.target.value = value;
                return;
              }
              void save({ [key]: next } as Partial<WakeConfig>);
            },
          }),
        ],
      });

    const endPhrasesField = (): unknown =>
      h('label', {
        className: 'dsh-pet-cfg__field',
        children: [
          h('span', { key: 'l', className: 'dsh-pet-cfg__flabel', children: t('wakeEndPhrases') }),
          h('input', {
            key: 'i',
            type: 'text',
            defaultValue: wake.endPhrases.join('，'),
            disabled: busy,
            onBlur: (e: { target: { value: string } }) => {
              const next = e.target.value
                .split(/[,，、;；\s]+/u)
                .map((x) => x.trim())
                .filter((x) => x !== '');
              if (next.length === 0) {
                e.target.value = wake.endPhrases.join('，');
                return;
              }
              if (next.join('|') === wake.endPhrases.join('|')) return;
              void save({ endPhrases: next });
            },
          }),
        ],
      });

    const modelReady = host?.model?.ready === true;
    const modelDownloading = host?.model?.downloading === true;
    const modelText = modelReady
      ? t('wakeModelReady') + (host?.engine === 'ready' ? ' · ' + t('wakeEngineReady') : '')
      : modelDownloading
        ? t('wakeModelDownloading')
        : t('wakeModelMissing');

    return h('div', {
      className: 'dsh-pet-cfg__card',
      children: [
        cardHead(t('wakeTitle'), t('wakeHint')),
        h('div', {
          className: 'dsh-pet-cfg__toggle',
          children: [
            h('label', {
              children: [
                h('input', {
                  type: 'checkbox',
                  checked: wake.enabled,
                  disabled: busy,
                  onChange: (e: { target: { checked: boolean } }) => void save({ enabled: e.target.checked }),
                }),
                h('span', { children: t('wakeEnabled') }),
              ],
            }),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: t('wakePhrase') + '：' + wake.phrase + ' · ' + t('wakePhraseHint'),
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            num('wakeThreshold', 'threshold', 0.05),
            num('wakeSilence', 'silenceMs', 50),
            num('wakeCooldown', 'cooldownMs', 100),
            num('wakeConversationIdle', 'conversationIdleMs', 500),
            num('wakeArmTimeout', 'armTimeoutMs', 1000),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            textField('wakeGreeting', 'greetingText', wake.greetingText),
            textField('wakeBye', 'byeText', wake.byeText),
            endPhrasesField(),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__toggle',
          children: [
            h('label', {
              children: [
                h('input', {
                  type: 'checkbox',
                  checked: wake.wakeFromSleep,
                  disabled: busy,
                  onChange: (e: { target: { checked: boolean } }) => void save({ wakeFromSleep: e.target.checked }),
                }),
                h('span', { children: t('wakeFromSleep') }),
              ],
            }),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: [
            t('wakeModel') + '：' + modelText,
            modelReady
              ? null
              : h('button', {
                  key: 'dl',
                  type: 'button',
                  className: 'dsh-pet-cfg__btn is-sm',
                  disabled: busy || modelDownloading,
                  onClick: () => void downloadModel(),
                  children: t('wakeDownload'),
                }),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children:
            t('wakeStatusLabel') +
            '：' +
            t(PHASE_KEY[run.phase]) +
            (run.detail !== undefined && run.phase !== 'disabled' ? '（' + run.detail + '）' : '') +
            (msg !== '' ? ' · ' + msg : ''),
        }),
      ],
    });
  };
}
