/**
 * TTS 服务商配置卡（全局）：火山引擎（豆包语音）、小米 MiMo、BreezeBlue 的凭据与 BreezeBlue 音色。
 *
 * 自包含：读写顶层 `ttsProviders` 段（PUT /config 只带 pets + ttsProviders，其余字段由宿主透传保留），
 * 保存后把成品交给容器（petBridge.reload）。凭据只保存在本机用户配置里。
 * 输入框在失焦时保存（改完按 Tab/点击别处即可）；保存后在「语音」卡选择对应音色（新出现的音色可能要刷新设置页）。
 * @module dsh-pet/src/client/settings/tts-providers-card
 */
import type { FunctionComponent } from 'react';
import { ROUTE_PATH } from '../../shared/constants.ts';
import { normalizeTtsProviders, type TtsProvidersConfig } from '../../shared/tts-providers.ts';
import { petBridge } from './bridge.ts';
import type { SettingsRuntime } from './runtime.ts';
import { makeUiKit } from './ui.ts';

/**
 * 造 TTS 服务商配置卡。
 *
 * @param rt - 注入的 react 能力与翻译函数。
 * @returns 卡片组件。
 */
export function makeTtsProvidersCard(rt: SettingsRuntime): FunctionComponent {
  const { h, t, useState, useEffect, useRef } = rt;
  const { cardHead } = makeUiKit({ h, t });

  return function TtsProvidersCard() {
    const [tts, setTts] = useState<TtsProvidersConfig>(normalizeTtsProviders(undefined));
    const [pets, setPets] = useState<unknown[] | null>(null);
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState('');
    const ttsRef = useRef(tts);
    ttsRef.current = tts;
    const petsRef = useRef<unknown[] | null>(null);
    petsRef.current = pets;

    useEffect(() => {
      let alive = true;
      void (async () => {
        try {
          const r = await fetch(ROUTE_PATH + '/config', { cache: 'no-store' });
          const body = (await r.json().catch(() => null)) as Record<string, Record<string, unknown>> | null;
          if (!alive || body === null) return;
          const main = body.main;
          if (main !== undefined) {
            setTts(normalizeTtsProviders(main.ttsProviders));
            setPets(Array.isArray(main.pets) ? (main.pets as unknown[]) : null);
          }
        } catch {
          /* 读不到配置：保留默认值，用户改动时再报错 */
        }
      })();
      return () => {
        alive = false;
      };
    }, []);

    /** 保存 ttsProviders 段：只提交 pets + ttsProviders，其余用户字段由宿主透传保留。 */
    const save = async (next: TtsProvidersConfig): Promise<void> => {
      setBusy(true);
      setMsg('');
      try {
        const r = await fetch(ROUTE_PATH + '/config', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pets: petsRef.current ?? [], ttsProviders: next }),
        });
        const body = (await r.json().catch(() => null)) as {
          ok?: unknown;
          reason?: unknown;
          main?: Record<string, unknown>;
        } | null;
        // 成功响应体是成品聚合（没有 ok 字段）；失败才是 { ok:false, reason }。
        if (!body || body.ok === false || body.main === undefined || body.main === null) {
          setMsg(t('wakeSaveFailed') + (typeof body?.reason === 'string' ? '：' + body.reason : ''));
          return;
        }
        setTts(normalizeTtsProviders(next));
        setMsg(t('wakeSaved'));
        petBridge.reload(body as Record<string, Record<string, unknown>>);
      } catch {
        setMsg(t('wakeSaveFailed'));
      } finally {
        setBusy(false);
      }
    };

    /** 一个文本/密码输入：失焦时保存（值没变不保存）。 */
    const field = (label: string, value: string, onSave: (next: string) => void, secret = false): unknown =>
      h('label', {
        className: 'dsh-pet-cfg__field',
        children: [
          h('span', { key: 'l', className: 'dsh-pet-cfg__flabel', children: t(label) }),
          h('input', {
            key: 'i',
            type: secret ? 'password' : 'text',
            defaultValue: value,
            disabled: busy,
            onBlur: (e: { target: { value: string } }) => {
              const next = e.target.value.trim();
              if (next === value) return;
              onSave(next);
            },
          }),
        ],
      });

    const saveVolc = (patch: Partial<TtsProvidersConfig['volc']>): void => {
      void save({ ...ttsRef.current, volc: { ...ttsRef.current.volc, ...patch } });
    };
    const saveXiaomi = (patch: Partial<TtsProvidersConfig['xiaomi']>): void => {
      void save({ ...ttsRef.current, xiaomi: { ...ttsRef.current.xiaomi, ...patch } });
    };
    const saveBreezeblue = (patch: Partial<TtsProvidersConfig['breezeblue']>): void => {
      void save({ ...ttsRef.current, breezeblue: { ...ttsRef.current.breezeblue, ...patch } });
    };

    return h('div', {
      className: 'dsh-pet-cfg__card',
      children: [
        cardHead(t('ttsProvidersTitle'), t('ttsProvidersHint')),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: t('ttsVolcTitle'),
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            field('ttsVolcAppId', tts.volc.appId, (v) => saveVolc({ appId: v })),
            field('ttsVolcToken', tts.volc.token, (v) => saveVolc({ token: v }), true),
            field('ttsVolcCluster', tts.volc.cluster, (v) => saveVolc({ cluster: v })),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: t('ttsXiaomiTitle'),
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            field('ttsXiaomiKey', tts.xiaomi.apiKey, (v) => saveXiaomi({ apiKey: v }), true),
            field('ttsXiaomiModel', tts.xiaomi.model, (v) => saveXiaomi({ model: v })),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: t('ttsBreezeblueTitle'),
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            field('ttsBreezeKey', tts.breezeblue.apiKey, (v) => saveBreezeblue({ apiKey: v }), true),
            field('ttsBreezeModel', tts.breezeblue.model, (v) => saveBreezeblue({ model: v })),
            field('ttsBreezeVoices', tts.breezeblue.voiceIds.join(','), (v) =>
              saveBreezeblue({
                voiceIds: v
                  .split(/[,，\s]+/u)
                  .map((x) => x.trim())
                  .filter((x) => x !== ''),
              }),
            ),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__note',
          children: t('ttsProvidersRefreshTip') + (msg !== '' ? ' · ' + msg : ''),
        }),
      ],
    });
  };
}
