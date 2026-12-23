import { describe, expect, it, vi } from 'vitest'
import { collectDshProvisionedCredentials, type DshSecretReader } from '../dsh-credentials'

function reader(entries: Record<string, string>, failures: Record<string, Error> = {}): DshSecretReader {
  return {
    has: (key) => Object.prototype.hasOwnProperty.call(entries, key) || key in failures,
    getPlaintext: (key) => {
      if (failures[key]) throw failures[key]
      return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null
    }
  }
}

describe('collectDshProvisionedCredentials', () => {
  it('returns only allowlisted configured DSH credentials and never arbitrary secrets', () => {
    const secrets = reader({
      DEEPSEEK_API_KEY: '  deepseek-test-key  ',
      DEEPSEEK_BASE_URL: '  https://gateway.example.com/v1/  ',
      OPENAI_API_KEY: 'openai-secret',
      ADE_PROXY_SECRET: 'proxy-secret'
    })
    expect(collectDshProvisionedCredentials(secrets)).toEqual({
      DEEPSEEK_API_KEY: 'deepseek-test-key',
      DEEPSEEK_BASE_URL: 'https://gateway.example.com/v1'
    })
  })

  it('omits missing, blank or invalid DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL', () => {
    expect(collectDshProvisionedCredentials(reader({}))).toEqual({})
    expect(collectDshProvisionedCredentials(reader({ DEEPSEEK_API_KEY: '   ' }))).toEqual({})
    const warn = vi.fn()
    expect(
      collectDshProvisionedCredentials(
        reader({
          DEEPSEEK_BASE_URL: 'ftp://gateway.example.com',
          DEEPSEEK_API_KEY: 'deepseek-test-key'
        }),
        warn
      )
    ).toEqual({ DEEPSEEK_API_KEY: 'deepseek-test-key' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('DEEPSEEK_BASE_URL')
    expect(warn.mock.calls[0][0]).not.toContain('gateway.example.com')
  })

  it('fails closed on decrypt error and logs only the key name and error class', () => {
    const warn = vi.fn()
    const error = new Error('decrypt failed: secret-value-should-not-leak')
    error.name = 'DecryptError'
    const result = collectDshProvisionedCredentials(
      reader({}, { DEEPSEEK_API_KEY: error }),
      warn
    )
    expect(result).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
    const message = warn.mock.calls[0][0] as string
    expect(message).toContain('DEEPSEEK_API_KEY')
    expect(message).toContain('DecryptError')
    expect(message).not.toContain('secret-value-should-not-leak')
  })
})
