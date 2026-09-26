import { afterEach, beforeEach } from 'vitest'
import { installFetchFakes, resetFakes } from './fakes'

beforeEach(() => installFetchFakes())
afterEach(() => resetFakes())
