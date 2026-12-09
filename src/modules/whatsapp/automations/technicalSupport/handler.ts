import pool from '../../../../db/pool';
import { logger } from '../../../../utils';
import { registerWhatsAppHandler } from '../registry';
import type { HandlerResult, InboundContext, WaConversationRow } from '../types';
import { runTechnicalSupportAgent } from './agent';
import { applySupportPolicies } from './policyLayer';

export const TECHNICAL_SUPPORT_BOT_KEY = 'technical_support_bot';

const DEFAULT_HUMAN_MUTE_MINUTES = 60;

const VOICE_UNSUPPORTED_REPLY =
  'معلش، الرسائل الصوتية مش مدعومة هنا 🙏 لو سمحت اكتب رسالتك نص عشان أقدر أساعدك.';

const FALLBACK_REPLY =
  'وصلتني رسالتك 🙂 قولي مشكلتك بالتفصيل وأنا معاك خطوة بخطوة.';

function isVoiceOrAudioInbound(ctx: InboundContext): boolean {
  const mimeCandidates = [
    ctx.media?.mimetype,
    typeof ctx.metadata?.media_mimetype === 'string'
      ? ctx.metadata.media_mimetype
      : null,
  ];
  for (const raw of mimeCandidates) {
    if (!raw) continue;
    const mime = raw.toLowerCase();
    if (
      mime.startsWith('audio/') ||
      mime.includes('ogg') ||
      mime.includes('opus')
    ) {
      return true;
    }
  }
  // Gateway may mark voice notes as type ptt even when media download fails
  const mediaType =
    ctx.metadata?.wa_message_type ??
    ctx.metadata?.media_type ??
    ctx.metadata?.type;
  if (typeof mediaType === 'string') {
    const t = mediaType.toLowerCase();
    if (t === 'ptt' || t === 'audio' || t === 'voice' || t === 'voip') return true;
  }
  return false;
}

function getHumanMuteMinutes(ctx: InboundContext): number {
  const raw = ctx.service?.config?.human_mute_minutes;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return DEFAULT_HUMAN_MUTE_MINUTES;
}

function parseMuteUntil(meta: Record<string, unknown>): Date | null {
  const raw = meta.human_mute_until;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * After inbox takeover, AI is muted briefly.
 * waiting_human = team notified but bot must keep answering students.
 */
async function maybeResumeFromHumanMute(
  conversation: WaConversationRow,
  muteMinutes: number,
): Promise<WaConversationRow> {
  if (conversation.status === 'bot' || conversation.status === 'closed') {
    return conversation;
  }
  // Escalation flag only — keep the bot answering every student message.
  if (conversation.status === 'waiting_human') {
    return conversation;
  }

  const now = Date.now();
  const muteUntil = parseMuteUntil(conversation.metadata || {});
  let expired = false;

  if (muteUntil) {
    expired = muteUntil.getTime() <= now;
  } else if (conversation.assigned_at) {
    const assignedAt = new Date(conversation.assigned_at).getTime();
    expired = Number.isFinite(assignedAt) && assignedAt + muteMinutes * 60_000 <= now;
  } else {
    expired = true;
  }

  if (!expired) return conversation;

  const result = await pool.query<WaConversationRow>(
    `UPDATE wa_conversations
     SET status = 'bot',
         metadata = (COALESCE(metadata, '{}'::jsonb) - 'human_mute_until'),
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, service_id, session_slug, tenant_id, student_user_id,
               contact_phone, status, metadata, wwebjs_conversation_id,
               last_message_at, assigned_at, created_at, updated_at`,
    [conversation.id],
  );
  const row = result.rows[0];
  if (!row) return conversation;

  logger.info(
    { conversationId: conversation.id },
    'support bot resumed after human mute expired',
  );
  return {
    ...row,
    metadata:
      typeof row.metadata === 'string'
        ? JSON.parse(row.metadata as unknown as string)
        : row.metadata || {},
  };
}

async function onInbound(ctx: InboundContext): Promise<HandlerResult> {
  if (!ctx.service?.is_enabled) {
    return { handled: false };
  }

  let conversation = ctx.conversation;
  if (conversation && conversation.status !== 'bot') {
    conversation = await maybeResumeFromHumanMute(
      conversation,
      getHumanMuteMinutes(ctx),
    );
    ctx = { ...ctx, conversation };

    // Human actively owns the chat (inbox reply) → mute AI until timer ends
    if (conversation.status === 'human' || conversation.status === 'closed') {
      logger.info(
        {
          conversationId: conversation.id,
          status: conversation.status,
          humanMuteUntil: conversation.metadata?.human_mute_until ?? null,
        },
        'support bot skipped (human mute active)',
      );
      return { handled: true };
    }
  }

  // Chat-open / protocol noise often arrives as empty bodies with distinct wa_message_ids.
  // Replying to each produces 3–4 greetings when a user first starts chatting.
  // Keep media_error events — gateway failed to download the image; agent should ask to resend.
  if (!ctx.body?.trim() && !ctx.media && !ctx.mediaError) {
    logger.info(
      { waMessageId: ctx.waMessageId, fromPhone: ctx.fromPhone },
      'support bot skipped (empty non-media inbound)',
    );
    return { handled: true };
  }

  if (isVoiceOrAudioInbound(ctx)) {
    logger.info(
      {
        waMessageId: ctx.waMessageId,
        fromPhone: ctx.fromPhone,
        mime: ctx.media?.mimetype || ctx.metadata?.media_mimetype || null,
      },
      'support bot rejected voice/audio inbound',
    );
    return {
      handled: true,
      reply: VOICE_UNSUPPORTED_REPLY,
      metadata: { voice_unsupported: true },
    };
  }

  try {
    const result = await runTechnicalSupportAgent(ctx);
    const layered = await applySupportPolicies({
      draft: result.reply,
      studentText: ctx.body || '',
      metadata: result.metadata,
    });
    const reply = (layered.reply || '').trim() || FALLBACK_REPLY;
    return {
      handled: true,
      reply,
      escalate: result.escalate,
      metadata: {
        ...(result.metadata || {}),
        ...layered.metadata,
      },
    };
  } catch (err) {
    logger.error({ err }, 'technical_support_bot handler error');
    return {
      handled: true,
      reply:
        'معلش، حصل خطأ مش متوقع. جرّب تاني بعدين أو كلّم المدرس.',
    };
  }
}

export function registerTechnicalSupportBot(): void {
  registerWhatsAppHandler({
    key: TECHNICAL_SUPPORT_BOT_KEY,
    onInbound,
  });
  logger.info('Registered WhatsApp handler: technical_support_bot');
}
