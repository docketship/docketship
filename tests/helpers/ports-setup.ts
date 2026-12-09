// #1069: a vitest setup file. Every node test file starts with the test ports (tests/helpers/test-ports.ts) installed.
import { installPorts } from './install-ports.js'
import { testPorts } from './test-ports.js'
import './test-owner.js'

installPorts(testPorts())
