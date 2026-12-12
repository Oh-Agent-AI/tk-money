import { join } from 'node:path'
import type {
  CloneMode,
  ShotNarrativeRole,
  ShotSlotType,
  StoryboardBlueprint,
  StoryboardShot,
  VisualLock
} from '../../shared/contracts'
import { extractKeyframes1fps, probeVideo } from '../media/ffprobe-ffmpeg'

export interface AnalyzeCompetitorVideoOptions {
  benchmarkId: string
  videoPath: string
  cloneMode: CloneMode
  workDir: string
}

interface ShotTemplate {
  role: ShotNarrativeRole
  slotType: ShotSlotType
  weight: number
  visualDesc: string
  scriptLine: string
  camera: string
  transition: string
  annotationNote: string | null
}

function round1(val: number): number {
  return Math.round(val * 10) / 10
}

function selectShotTemplates(durationSec: number): ShotTemplate[] {
  if (durationSec < 5) {
    return [
      {
        role: 'hook',
        slotType: 'ai_generated',
        weight: 0.3,
        visualDesc: '前 1-3 秒强视觉反差开场，快速拉起停留与好奇心（锁原片首屏构图节奏，替换场景血肉）',
        scriptLine: '别再随便买廉价款了，看看这款真实手感！',
        camera: '9:16 竖屏特写快推（黄金 3 秒钩子）',
        transition: 'hard_cut',
        annotationNote: 'AI 生成变体钩子槽位，可一键替换不同开场人群/场景做 A/B 测'
      },
      {
        role: 'product_demo',
        slotType: 'factory_footage_slot',
        weight: 0.45,
        visualDesc: '核心产品近景实拍演示，清晰展示材质细节、回弹/结构动作与真实尺寸比例',
        scriptLine: '近距离看这做工和回弹质感，到手和镜头里一模一样。',
        camera: '桌面微距实拍特写，稳定无畸变',
        transition: 'hard_cut',
        annotationNote: '强制绑定工厂实拍素材槽位（禁止 AI 重绘产品外观与纹理）'
      },
      {
        role: 'cta',
        slotType: 'ai_generated',
        weight: 0.25,
        visualDesc: '产品礼盒/多色款收尾定格，留出底部挂车锚点与促销贴纸安全区',
        scriptLine: '同款限时优惠就在左下角小黄车，先抢先得！',
        camera: '9:16 居中定机位收尾（底部留白 20% 给挂车锚点）',
        transition: 'hard_cut',
        annotationNote: '价格/倒计时/小黄车箭头严禁烧进 AI 画面，在剪映草稿后期叠加'
      }
    ]
  }

  if (durationSec < 10) {
    return [
      {
        role: 'hook',
        slotType: 'ai_generated',
        weight: 0.25,
        visualDesc: '前 3 秒高冲击痛点或动作钩子，复刻原片首镜节奏与景别切换',
        scriptLine: '压力大到睡不着？试试这个办公室爆火解压神器！',
        camera: '9:16 首屏特写急推',
        transition: 'hard_cut',
        annotationNote: '支持生成 3 个钩子变体测前 3 秒留存'
      },
      {
        role: 'pain_point',
        slotType: 'ai_generated',
        weight: 0.22,
        visualDesc: '使用场景痛点共鸣镜头（对比传统竞品易坏、手感差或无聊场景）',
        scriptLine: '以前买的不是太硬就是玩两天就坏，根本不解压。',
        camera: '中景生活场景手持跟拍',
        transition: 'hard_cut',
        annotationNote: 'AI 场景换血肉槽位，严禁出现任何竞品品牌与水印'
      },
      {
        role: 'product_demo',
        slotType: 'factory_footage_slot',
        weight: 0.35,
        visualDesc: '核心产品工厂/实拍操作演示，完整呈现核心卖点与物理反馈细节',
        scriptLine: '看这个真实按压回弹效果，食品级材质拿在手里超舒服。',
        camera: '45度俯拍 + 微距手部交互特写',
        transition: 'hard_cut',
        annotationNote: '强制绑定工厂实拍槽位，确保 TikTok/YouTube 实物一致性审核通过'
      },
      {
        role: 'cta',
        slotType: 'ai_generated',
        weight: 0.18,
        visualDesc: '多规格展示与行动号召定格镜头，预留字幕与购物车安全区',
        scriptLine: '今天下单还有礼盒优惠，点击下方链接直接带走！',
        camera: '居中定机位微推',
        transition: 'hard_cut',
        annotationNote: '促销贴纸与挂车提示在剪映草稿文本/贴纸轨后期添加'
      }
    ]
  }

  if (durationSec < 20) {
    return [
      {
        role: 'hook',
        slotType: 'ai_generated',
        weight: 0.2,
        visualDesc: '0-3s 黄金视觉钩子：高饱和动作起手，瞬间吸引目标人群停留',
        scriptLine: '刷到这条别划走！这才是今年最上头的爆款好物！',
        camera: '9:16 极速特写切入',
        transition: 'hard_cut',
        annotationNote: 'Fast Clone 核心 A/B 测试位，推荐准备 2-3 个钩子版本'
      },
      {
        role: 'pain_point',
        slotType: 'ai_generated',
        weight: 0.18,
        visualDesc: '痛点切入与情绪共振场景，承接开场钩子引出解决方案',
        scriptLine: '每天工作学习紧绷一整天，普通小物件根本没法释放压力。',
        camera: '生活化中近景自然光',
        transition: 'hard_cut',
        annotationNote: 'AI 换场景槽位，保持与原片一致的节拍时长'
      },
      {
        role: 'product_demo',
        slotType: 'factory_footage_slot',
        weight: 0.28,
        visualDesc: '产品核心卖点近景实拍：突出材质纹理、工艺细节与真实使用体验',
        scriptLine: '重点看这个实拍细节，手感细腻、回弹稳，怎么捏都不变形。',
        camera: '微距特写实拍（手部自然操作）',
        transition: 'hard_cut',
        annotationNote: '强制绑定工厂/实拍素材，锁定产品外观 100% 真实'
      },
      {
        role: 'social_proof',
        slotType: 'factory_footage_slot',
        weight: 0.19,
        visualDesc: '工厂打包/批量现货/多色开箱实拍，建立信任背书与品质确定性',
        scriptLine: '源头工厂直发，礼盒现货秒发，买过的人都在回购送朋友。',
        camera: '实拍横移展示多款/开箱场景',
        transition: 'hard_cut',
        annotationNote: '推荐绑定仓库实拍、打包视频或买家秀实拍素材'
      },
      {
        role: 'cta',
        slotType: 'ai_generated',
        weight: 0.15,
        visualDesc: '高质感收尾定格画面，为多语种字幕和挂车按钮预留清晰空间',
        scriptLine: '趁活动价还没涨，赶紧点左下角链接选你喜欢的款式！',
        camera: '居中定格微拉',
        transition: 'hard_cut',
        annotationNote: '价格/促销/挂车引导仅在剪映后期轨添加'
      }
    ]
  }

  return [
    {
      role: 'hook',
      slotType: 'ai_generated',
      weight: 0.14,
      visualDesc: '0-3s 强冲突/强好奇视觉钩子，第一时间截停信息流滑动',
      scriptLine: '为什么大家都在抢这款？看完这 20 秒你就懂了！',
      camera: '9:16 竖屏特写快推',
      transition: 'hard_cut',
      annotationNote: '首屏钩子变体槽位'
    },
    {
      role: 'pain_point',
      slotType: 'ai_generated',
      weight: 0.15,
      visualDesc: '高频痛点场景再现，清晰交代“为什么需要它”',
      scriptLine: '平时买同类型产品，最怕材质廉价、掉色或体验翻车。',
      camera: '中景生活痛点场景',
      transition: 'hard_cut',
      annotationNote: 'AI 场景生成槽位，规避竞品画面与商标'
    },
    {
      role: 'product_demo',
      slotType: 'factory_footage_slot',
      weight: 0.22,
      visualDesc: '产品核心主卖点实拍演示（主功能/核心互动动作特写）',
      scriptLine: '我们直接上实拍测试：从手感到做工，细节拉满。',
      camera: '桌面微距特写',
      transition: 'hard_cut',
      annotationNote: '强制绑定工厂实拍素材槽位 #1'
    },
    {
      role: 'product_demo',
      slotType: 'factory_footage_slot',
      weight: 0.18,
      visualDesc: '产品材质对比/耐用度实测近景，强化差异化卖点记忆',
      scriptLine: '反复测试依然稳稳回弹，细节经得起放大镜考验。',
      camera: '特写慢动作/近景实拍',
      transition: 'hard_cut',
      annotationNote: '强制绑定工厂实拍素材槽位 #2'
    },
    {
      role: 'social_proof',
      slotType: 'factory_footage_slot',
      weight: 0.17,
      visualDesc: '多色款式阵列、礼盒开箱或产线质检实拍，打消下单顾虑',
      scriptLine: '全系礼盒装现货直发，自用解压、送人都很有面子。',
      camera: '实拍平移展示',
      transition: 'hard_cut',
      annotationNote: '绑定开箱/仓库/多款式实拍素材'
    },
    {
      role: 'cta',
      slotType: 'ai_generated',
      weight: 0.14,
      visualDesc: '产品英雄镜头收尾定格，底部预留购物锚点与倒计时安全区',
      scriptLine: '现在点击下方小黄车享专属折扣，库存不多先到先得！',
      camera: '居中定机位收尾',
      transition: 'hard_cut',
      annotationNote: '字幕、价格贴纸与挂车标签仅在剪映草稿后期叠加'
    }
  ]
}

function buildVisualLock(cloneMode: CloneMode): VisualLock {
  const mustKeep = [
    '保持原片节奏曲线与 Hook -> Demo -> CTA 叙事弧线',
    '严格 9:16 竖屏构图（1080x1920）与高辨识度首屏主体占比',
    '核心产品特写清晰可辨（优先绑定工厂实拍素材槽位锁定材质与结构）'
  ]

  if (cloneMode === 'pro') {
    mustKeep.push('严格对齐 D1-D8 镜头景别切换节拍与主视觉色调一致性')
  }

  return {
    mustKeep,
    mustNot: [
      '严禁保留原竞品品牌 Logo、水印、字幕残留或商家标识',
      '严禁出现手机录屏 UI 边框、黑边或平台界面元素',
      '严禁 AI 生成导致产品外观畸变、纹理漂移或夸大功效画面'
    ],
    postOnly: [
      '多语种动态字幕与口播花字（剪映草稿文本轨后期添加）',
      '价格标签、限时促销贴纸与 AI 内容合规披露标签',
      'TikTok Shop / YouTube Shopping 挂车锚点与结尾 CTA 贴片'
    ]
  }
}

export async function analyzeCompetitorVideo(
  options: AnalyzeCompetitorVideoOptions
): Promise<StoryboardBlueprint> {
  const { benchmarkId, videoPath, cloneMode, workDir } = options

  const videoMeta = await probeVideo(videoPath)
  const keyframesDir = join(workDir, 'keyframes')
  const keyframes = await extractKeyframes1fps(videoPath, keyframesDir, 12)

  const totalDuration = Math.max(1.5, round1(videoMeta.durationSec || 3.0))
  const templates = selectShotTemplates(totalDuration)

  let cursor = 0
  const shots: StoryboardShot[] = templates.map((tpl, idx) => {
    const isLast = idx === templates.length - 1
    let durationSec = isLast
      ? round1(totalDuration - cursor)
      : round1(totalDuration * tpl.weight)

    if (durationSec < 0.3) {
      durationSec = 0.3
    }

    const startSec = round1(cursor)
    const endSec = round1(startSec + durationSec)
    cursor = endSec

    const midSec = (startSec + endSec) / 2
    const frameIndex =
      keyframes.length > 0
        ? Math.min(keyframes.length - 1, Math.max(0, Math.floor(midSec)))
        : -1
    const keyframePath = frameIndex >= 0 ? keyframes[frameIndex] : null

    const shotNumber = String(idx + 1).padStart(2, '0')
    return {
      shotId: `S${shotNumber}`,
      index: idx + 1,
      startSec,
      endSec,
      durationSec,
      role: tpl.role,
      slotType: tpl.slotType,
      visualDesc: tpl.visualDesc,
      scriptLine: tpl.scriptLine,
      camera: tpl.camera,
      transition: tpl.transition,
      keyframePath,
      boundAssetId: null,
      boundAssetPath: null,
      annotationNote: tpl.annotationNote
    }
  })

  const visualLock = buildVisualLock(cloneMode)
  const factorySlotsCount = shots.filter((s) => s.slotType === 'factory_footage_slot').length

  // 如实标注：这里只有真实抽帧 + 按片长套模板的骨架，没有分析视频内容。
  // 钩子/口播等描述都是模板示例，绝不能写成对原片的观察结论。
  const hookSummary = `骨架草稿：按片长 ${totalDuration}s 套用 ${shots.length} 镜模板（含 ${factorySlotsCount} 个实拍槽位）。没有分析视频内容，口播词是模板示例，需要模型或人工改写。`
  const pacingNotes = `原片时长 ${videoMeta.durationSec.toFixed(2)}s（${videoMeta.width}x${videoMeta.height} @ ${videoMeta.fps}fps，${videoMeta.hasAudio ? '含音轨' : '无音轨'}）；各镜头时长为按片长套用模板的切分值，不代表对原片剪辑节奏的观测。输出统一规范为 1080x1920 30fps 9:16 竖屏。`

  return {
    benchmarkId,
    mode: cloneMode,
    videoMeta,
    shots,
    visualLock,
    hookSummary,
    pacingNotes,
    analysisSource: 'template'
  }
}
