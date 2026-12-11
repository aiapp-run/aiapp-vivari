const PORT_BAND_PATTERN = /^(\d+)-(\d+)$/;

export interface TestPortBand {
  readonly start: number;
  readonly end: number;
}

export function parseTestPortBand(value: string | undefined, requiredPortCount: number): TestPortBand {
  if (!Number.isSafeInteger(requiredPortCount) || requiredPortCount < 1) {
    throw new Error('requiredPortCount must be a positive safe integer');
  }
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `AIAPP_TEST_PORT_BAND is required (expected START-END with at least ${String(requiredPortCount)} consecutive ports)`,
    );
  }
  const match = PORT_BAND_PATTERN.exec(value.trim());
  if (match === null) {
    throw new Error('AIAPP_TEST_PORT_BAND must be START-END using ports 1-65535');
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end)
    || start < 1
    || start > 65535
    || end < 1
    || end > 65535
  ) {
    throw new Error('AIAPP_TEST_PORT_BAND must use ports 1-65535');
  }
  if (start > end) {
    throw new Error('AIAPP_TEST_PORT_BAND start must not exceed end');
  }
  const availablePortCount = end - start + 1;
  if (availablePortCount < requiredPortCount) {
    throw new Error(
      `AIAPP_TEST_PORT_BAND provides ${String(availablePortCount)} consecutive ports; ${String(requiredPortCount)} consecutive ports required`,
    );
  }
  return { start, end };
}

export function readTestPortBand(requiredPortCount: number): TestPortBand {
  return parseTestPortBand(process.env.AIAPP_TEST_PORT_BAND, requiredPortCount);
}
