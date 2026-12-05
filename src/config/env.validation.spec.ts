import { envValidationSchema } from './env.validation';

describe('production visitor Q&A configuration', () => {
  const production = {
    NODE_ENV: 'production',
    MONGO_URI: 'mongodb://localhost/test',
    JWT_ACCESS_SECRET: 'test-only-access-secret',
    JWT_REFRESH_SECRET: 'test-only-refresh-secret',
  };

  it.each([
    [undefined, true],
    ['false', false],
  ] as const)('resolves ASK_ENABLED=%s to %s', (setting, expected) => {
    const { value, error } = envValidationSchema.validate({ ...production, ASK_ENABLED: setting });
    expect(error).toBeUndefined();
    expect(value.ASK_ENABLED).toBe(expected);
  });
});
