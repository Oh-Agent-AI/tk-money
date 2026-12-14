import { describe, expect, it } from 'vitest'
import { isProductAttachItem, looksLikeCommerceTemplate } from '../coordinator/promotion-baseline'

describe('promotion commerce wording', () => {
  it('treats softener negations as a request for product links or a cart', () => {
    const requests = [
      'Do not forget to add product links',
      'Do not forget to add product links to the post',
      "Don't forget to add the product link",
      "Don't worry, just add the product link",
      'No worries, add product links',
      'not only views but also product links',
      '没关系，加上购物车',
      '不用担心，直接加购物车',
      '别担心，把商品链接带上',
      '别忘了加购物车',
      '不要忘记添加商品链接',
      '没关系，直接带货',
      'Do not write long text, add product links',
      'Not only write a post, also add product links',
      'No problem, add product links',
      'Do not worry, clone the product video',
      'Replicate a viral product video',
      '把商品橱窗挂上',
      '引导下单购买',
      '不能不带货',
      '不要写长文，直接加商品链接',
      'Remake the viral video'
    ]
    for (const title of requests) {
      expect(looksLikeCommerceTemplate({ title }), title).toBe(true)
    }
  })

  it('keeps real refusals allowed', () => {
    const refusals = [
      'Do not add product links or shopping carts',
      'Do not add product links',
      '不要在内容里出现任何形式的购物车',
      '看播放和关注，不挂车',
      '不带货',
      '不用带货，只看播放',
      '没有购物车',
      '未挂车',
      '不复刻',
      '无需带货',
      '无购物车',
      'Do not add product links, shopping carts',
      'Write a post about product launches'
    ]
    for (const title of refusals) {
      expect(looksLikeCommerceTemplate({ title }), title).toBe(false)
    }
  })

  it('does not mistake ordinary words containing 别 for a negation', () => {
    expect(looksLikeCommerceTemplate({ title: '特别适合加购物车' })).toBe(true)
    expect(looksLikeCommerceTemplate({ title: '区别在文案风格' })).toBe(false)
  })

  it('lets style copying pass and catches clone wording split across fields', () => {
    expect(looksLikeCommerceTemplate({ title: '复刻文案风格' })).toBe(false)
    expect(looksLikeCommerceTemplate({ title: '不复刻爆款视频' })).toBe(false)
    expect(looksLikeCommerceTemplate({ title: '复刻竞品爆款视频' })).toBe(true)
    expect(looksLikeCommerceTemplate({ title: '写一条内容帖', description: '复刻文案风格' })).toBe(false)
    expect(
      looksLikeCommerceTemplate({ title: 'Clone the caption style', description: 'Aim for views, engagement, follows, and clicks' })
    ).toBe(false)

    expect(
      looksLikeCommerceTemplate({
        title: 'Duplicate the product video',
        description: 'add the cart'
      })
    ).toBe(true)
    expect(
      looksLikeCommerceTemplate({
        title: 'Clone the viral video.',
        description: 'Show the product'
      })
    ).toBe(true)
  })

  it('keeps product checkout gated without treating unrelated video text as a clone target', () => {
    expect(looksLikeCommerceTemplate({ title: 'Drive readers to product checkout' })).toBe(true)
    expect(looksLikeCommerceTemplate({ title: 'Do not send readers to product checkout' })).toBe(false)
    expect(looksLikeCommerceTemplate({ title: 'Update the checkout documentation' })).toBe(false)
    expect(
      looksLikeCommerceTemplate({
        title: 'Clone the caption style',
        description: 'Make a short video about our community event'
      })
    ).toBe(false)
    expect(looksLikeCommerceTemplate({ title: 'Clone', description: 'The product video' })).toBe(true)
    expect(looksLikeCommerceTemplate({ title: 'Do not clone', description: 'The product video' })).toBe(false)
  })

  it('exposes one product-attach judgement for warm-up and promotion plans', () => {
    expect(isProductAttachItem({ title: '写一条内容帖', skuId: 'sku_1' })).toBe(true)
    expect(
      isProductAttachItem({
        title: '写一条内容帖',
        description: '最后别忘了加购物车',
        skuId: null
      })
    ).toBe(true)
    expect(
      isProductAttachItem({
        title: '写一条内容帖',
        description: '目标是播放、互动、关注和点击',
        skuId: null
      })
    ).toBe(false)
    expect(
      isProductAttachItem({
        title: '养号不挂车',
        description: '不会改成带货任务',
        skills: ['stage-warmup'],
        skuId: null
      })
    ).toBe(false)
  })
})
