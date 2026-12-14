import type { Config } from '@netlify/functions'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { renderJobs } from '../../db/schema.js'
import { finishJob, storeClipAndFinish } from '../lib/renders.mts'
import { pollRender, type VideoProvider } from '../lib/video.mts'

/**
 * Providers call this when a render completes, which usually beats the poll
 * loop. Jobs are matched by the provider's own id and closed out exactly once,
 * so a webhook arriving after the poller already finished is harmless.
 */
export default async (req: Request) => {
  let payload: { id?: string; request_id?: string }
  try {
    payload = await req.json()
  } catch {
    return new Response('Expected a JSON body.', { status: 400 })
  }

  const providerJobId = String(payload.id ?? payload.request_id ?? '')
  if (!providerJobId) {
    return new Response('No provider job id.', { status: 400 })
  }

  const [job] = await db
    .select()
    .from(renderJobs)
    .where(eq(renderJobs.providerJobId, providerJobId))
    .limit(1)

  if (!job) {
    // Not ours, or already cleaned up. Acknowledge so the provider stops retrying.
    return new Response('No matching job.', { status: 202 })
  }

  // The endpoint is public, so nothing in the payload is trusted: not the
  // status and certainly not a video URL. Ask the provider directly instead.
  const provider = (job.provider ?? 'replicate') as VideoProvider
  const poll = await pollRender(provider, providerJobId)

  try {
    if (poll.status === 'succeeded' && poll.videoUrl) {
      await storeClipAndFinish(job.id, job.projectId, job.shotNumber ?? 1, poll.videoUrl)
      return new Response('Stored.', { status: 200 })
    }

    if (poll.status === 'failed') {
      await finishJob(job.id, { status: 'failed', error: poll.error ?? 'The provider reported a failure.' })
      return new Response('Recorded.', { status: 200 })
    }
  } catch (error) {
    // Leave the job open: the poll loop will retry the download.
    console.error(`render-webhook failed for job ${job.id}:`, error)
    return new Response('Retry later.', { status: 500 })
  }

  return new Response('Ignored.', { status: 202 })
}

export const config: Config = {
  path: '/api/render-webhook',
  method: 'POST',
}
