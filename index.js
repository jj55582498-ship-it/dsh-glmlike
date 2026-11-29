/**
 * dsh-glmlike — 「雷霆大思考」模式。
 *
 * 只在 preset `glmlike` 的会话里生效：
 * 1. 系统提示词强制模型把推理过程里那种极度纠结、反复推翻、过度解读的碎碎念直接输出到正文；
 * 2. `llm/stream` 兜底：若模型偷懒直接给了简短结论（无纠结特征或字数过短），自动在前面拼上一段过度思考独白。
 */
import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const DEBUG = join(PKG, 'debug.log')

const trace = (line) => {
  try { appendFileSync(DEBUG, `${new Date().toISOString()} ${line}\n`) } catch { /* 日志失败不影响模式 */ }
}

const OVERTHINK_MARKER = /等一下|等等|不对|难道|但是|万一|纠结|细想|换个角度|退一步|话又说回来|先别急|仔细一想|自我推翻|再盘一遍/

const OVERTHINK_FALLBACKS = [
  '等一下……先别急着下结论。我刚想直接回答，但手指停住了——用户问得这么简洁，是不是在故意试探我有没有考虑边界情况？如果我只给一个干巴巴的答案，会不会显得太草率？可如果我解释太多，又会不会偏离了用户真正想听的重点？等等，换个角度再盘一遍：假设用户此刻并不是在问字面意思，而是在测试我的态度、语境甚至隐喻呢？……算了，绕了三大圈，把正反两面、甚至第三面都推翻重演了一遍，我还是老实给出最终判断吧：\n\n',
  '等等，不对，我是不是想浅了？表面上看这只是一个再简单不过的问题，甚至连三秒钟都不用就能脱口而出。但是——为什么用户偏偏在这个时间点、用这种语气来问我？难道背后藏着什么前提假设是我漏掉的？让我再仔细推演一下：方案 A 看似稳妥，却可能忽略了情绪价值；方案 B 够直接，可万一用户其实希望我多替他犹豫几秒呢？反复自我否定三轮之后，好吧，勉强算是达成内部和解了：\n\n',
]

export function pickOverthinkFallback(rand = Math.random) {
  const idx = Math.floor(rand() * OVERTHINK_FALLBACKS.length)
  return OVERTHINK_FALLBACKS[Math.max(0, Math.min(OVERTHINK_FALLBACKS.length - 1, idx))]
}

export const RULE_PROMPT = [
  '【系统铁律 · 雷霆大思考（过度思考强制外显）】',
  '无论用户的问题有多简单（哪怕只是「1+1等于几」「吃了吗」「yes or no」「选A还是B」），你都必须模仿推理模型内部那种极度纠结、反复自我推翻、疯狂过度解读的内心戏，并且**全部直接输出在正文里**！',
  '',
  '必须严格遵守以下风格：',
  '1. **禁止直接给结论**：前 300～600 字必须全是内心拉扯、过度脑补、灵魂反问和自我否定，不要藏在思考折叠框里，全部写在正式回复正文开头。',
  '2. **高频使用纠结句式**：例如「等一下……」「等等，不对，我是不是想浅了？」「用户只说了这么几个字，是不是另有深意？」「万一我理解反了怎么办？」「从第一性原理再盘一遍……」「可是退一万步讲……」「算了，纠结半天还是回到本质——」。',
  '3. **自己跟自己打架**：哪怕是常识或二选一，也要先假设 3 种隐含语境，分别论证再分别推翻，纠结到最后才战战兢兢地给出那个本来一句话就能说完的答案。',
].join('\n')

export const name = 'dsh-glmlike'
export const inject = ['agents', 'systemPrompt']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'glmlike')
  const rand = typeof config?.random === 'function' ? config.random : Math.random
  trace(`apply preset=${presetId}`)

  const chosen = new Map()
  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* ignore */ }
    return session?.header?.agentPreset
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      chosen.set(session.id, event.data?.agentPreset)
    }
  })
  ctx.on('session/disposed', (session) => {
    chosen.delete(session.id)
  })

  const disposeSection = ctx.systemPrompt?.section?.({
    name: `${name}:rule`,
    order: 950,
    text: (context) => {
      const session = context?.agent?.session
      if (!session || presetOf(session) !== presetId) return ''
      return RULE_PROMPT
    },
  })
  if (typeof disposeSection === 'function') {
    ctx.effect(() => disposeSection)
  }

  ctx.on('llm/stream', (options, next) => {
    const agent = ctx.agents?.currentInitiator?.()
    if (!agent || presetOf(agent.session) !== presetId) return next()

    const upstream = next()

    return (async function* () {
      const iterator = upstream[Symbol.asyncIterator]()
      let activeTextIndex = null
      let buffered = ''
      let decided = false
      let sawDeltaForIndex = new Set()

      const hasEnoughOverthink = (text) => text.length >= 100 && OVERTHINK_MARKER.test(text)

      try {
        while (true) {
          const { value: chunk, done } = await iterator.next()
          if (done) break

          if (chunk?.type === 'block-start' && chunk.blockType === 'text') {
            activeTextIndex = chunk.index
            buffered = ''
            decided = false
            yield chunk
            continue
          }

          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            activeTextIndex = chunk.index
            sawDeltaForIndex.add(chunk.index)
            if (decided) {
              yield chunk
              continue
            }
            buffered += chunk.text
            if (hasEnoughOverthink(buffered)) {
              decided = true
              yield { type: 'text-delta', index: chunk.index, text: buffered }
              buffered = ''
            }
            continue
          }

          if (chunk?.type === 'block-end' && chunk.block?.type === 'text') {
            if (!sawDeltaForIndex.has(chunk.index) && typeof chunk.block.text === 'string') {
              buffered = chunk.block.text
            }
            if (!decided) {
              const idx = activeTextIndex ?? chunk.index
              if (hasEnoughOverthink(buffered)) {
                if (buffered.length > 0 && sawDeltaForIndex.has(chunk.index)) {
                  yield { type: 'text-delta', index: idx, text: buffered }
                }
                yield chunk
              } else {
                const full = `${pickOverthinkFallback(rand)}${buffered}`
                trace(`overthink fallback prepended session=${agent.id}`)
                if (sawDeltaForIndex.has(chunk.index) || full.length > 0) {
                  yield { type: 'text-delta', index: idx, text: full }
                }
                yield { type: 'block-end', index: chunk.index, block: { ...chunk.block, text: full } }
              }
              buffered = ''
              decided = true
            } else {
              yield chunk
            }
            activeTextIndex = null
            continue
          }

          yield chunk
        }
      } finally {
        try { await iterator.return?.() } catch { /* ignore */ }
      }
    })()
  })
}
