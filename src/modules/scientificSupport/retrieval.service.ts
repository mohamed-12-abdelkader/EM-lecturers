import { EmbeddingService } from '../../services/embeddingService';
import { MilvusService } from '../../services/milvusService';
import { chunkText } from '../../utils/textChunking';
import { logger } from '../../utils';
import { ScientificSupportRepository } from './repository';
import { ScientificKnowledgeProcessingService } from './knowledgeProcessing.service';
import { ownerTypeToInt } from './types';

export interface ScientificChunkHit {
  score: number;
  chunk_text: string;
  subject_id: number;
  lesson_id: number;
  owner_type: number;
  owner_id: number;
  file_id: number;
  chunk_index: number;
}

function isUnavailable(err: any): boolean {
  const msg = String(err?.message ?? '');
  return (
    err?.code === 14 ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('No connection') ||
    msg.includes('OpenAI Embedding API error') ||
    msg.includes('OPENAI_API_KEY') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('Bad Gateway') ||
    msg.includes('timed out')
  );
}

export class ScientificRetrievalService {
  static async getSubjectIdsForTeacher(
    teacherId: number,
    subjectId?: number | null,
  ): Promise<number[]> {
    const assigned = await ScientificSupportRepository.listTeacherSubjectIds(teacherId);
    if (subjectId != null) {
      if (!assigned.includes(subjectId)) return [];
      return [subjectId];
    }
    return assigned;
  }

  static async retrieveForTeacher(
    query: string,
    teacherId: number,
    opts: { subjectId?: number | null; limit?: number } = {},
  ): Promise<ScientificChunkHit[]> {
    const limit = opts.limit ?? 5;
    const subjectIds = await this.getSubjectIdsForTeacher(teacherId, opts.subjectId);
    if (!subjectIds.length) return [];

    const knowledgeCount = await ScientificSupportRepository.countKnowledgeForTeacher(
      teacherId,
      subjectIds,
    );
    if (knowledgeCount <= 0) return [];

    try {
      const embedding = await EmbeddingService.generateEmbedding(query);
      try {
        return await MilvusService.searchScientificChunks(
          ScientificKnowledgeProcessingService.COLLECTION_NAME,
          embedding,
          teacherId,
          subjectIds,
          limit,
        );
      } catch (milvusError: any) {
        if (!isUnavailable(milvusError)) throw milvusError;
        logger.warn(
          { err: milvusError?.message },
          '[ScientificSupport] Milvus unavailable — Postgres fallback',
        );
        MilvusService.resetClient();
        return this.searchFromPostgres(query, teacherId, subjectIds, limit);
      }
    } catch (embedError: any) {
      if (!isUnavailable(embedError)) throw embedError;
      logger.warn(
        { err: embedError?.message },
        '[ScientificSupport] Embeddings unavailable — Postgres fallback',
      );
      return this.searchFromPostgres(query, teacherId, subjectIds, limit);
    }
  }

  private static async searchFromPostgres(
    query: string,
    teacherId: number,
    subjectIds: number[],
    limit: number,
  ): Promise<ScientificChunkHit[]> {
    const files = await ScientificSupportRepository.listCompletedFilesForSubjects(subjectIds);
    const allowed = files.filter(
      (f) => f.owner_type === 'admin' || (f.owner_type === 'teacher' && f.owner_id === teacherId),
    );

    const q = query.toLowerCase();
    const terms = q.split(/\s+/).filter((t) => t.length > 2);
    const hits: ScientificChunkHit[] = [];

    for (const file of allowed) {
      const chunks = chunkText(file.content_text || '', 500, 0.15);
      for (let i = 0; i < chunks.length; i += 1) {
        const text = chunks[i];
        const lower = text.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (lower.includes(term)) score += 1;
        }
        if (score > 0 || terms.length === 0) {
          hits.push({
            score,
            chunk_text: text,
            subject_id: Number(file.subject_id),
            lesson_id: Number(file.lesson_id),
            owner_type: ownerTypeToInt(file.owner_type),
            owner_id: Number(file.owner_id),
            file_id: Number(file.id),
            chunk_index: i,
          });
        }
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}
