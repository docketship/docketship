import { errorMessage } from '../util/errors.js'

export const errorText = (error: unknown): string => errorMessage(error)
