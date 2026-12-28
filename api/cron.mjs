import { handleCronRequest } from '../server/dist/cronHandler.js'

export default {
  fetch(request) {
    return handleCronRequest(request)
  },
}
