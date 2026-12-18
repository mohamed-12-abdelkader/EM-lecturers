import fs from 'fs/promises';
import path from 'path';
import { EmbeddingService } from '../../services/embeddingService';
import { MilvusService } from '../../services/milvusService';
import { MistralOcrService } from '../../services/mistralOcr';
import { chunkText } from '../../utils/textChunking';
import { logger } from '../../utils';
import { ScientificSupportRepository } from './repository';
import { ownerTypeToInt, type ScientificKnowledgeFile } from './types';

export class ScientificKnowledgeProcessingService {
  static readonly COLLECTION_NAME = 'scientific_knowledge_vectors';
  private static readonly CHUNK_SIZE = 500;
  private static readonly CHUNK_OVERLAP = 0.15;

  static async initializeCollection(): Promise<void> {
    await MilvusService.createScientificKnowledgeCollection({
      collectionName: this.COLLECTION_NAME,
      dimension: EmbeddingService.EMBEDDING_DIMENSION,
      metricType: 'IP',
      consistencyLevel: 'Bounded',
    });
  }

  static async extractTextFromUpload(file: Express.Multer.File): Promise<string> {
    const name = (file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();

    const needsOcr =
      mime === 'application/pdf' ||
      name.endsWith('.pdf') ||
      mime.startsWith('image/') ||
      /\.(png|jpe?g|webp|gif)$/i.test(name) ||
      mime.includes('word') ||
      mime.includes('officedocument') ||
      mime.includes('presentation') ||
      /\.(docx?|pptx?)$/i.test(name);

    if (needsOcr) {
      const ocr = await MistralOcrService.extractTextFromFile(file);
      return (ocr.text || '').trim();
    }

    const raw = await fs.readFile(file.path, 'utf-8');
    return raw.trim();
  }

  static enqueueProcess(fileId: number): void {
    setImmediate(() => {
      this.processFile(fileId).catch((err) => {
        logger.error({ err, fileId }, '[ScientificSupport] background process failed');
      });
    });
  }

  static async processFile(fileId: number): Promise<ScientificKnowledgeFile | null> {
    const file = await ScientificSupportRepository.getFile(fileId);
    if (!file) return null;

    const jobId = await ScientificSupportRepository.createJob(fileId);
    await ScientificSupportRepository.updateFileStatus(fileId, 'processing', {
      error: null,
    });

    try {
      let contentText = (file.content_text || '').trim();
      if (!contentText) {
        const absPath = path.isAbsolute(file.file_path)
          ? file.file_path
          : path.join(process.cwd(), file.file_path);
        const stub = {
          path: absPath,
          originalname: file.file_name,
          mimetype: file.file_type || 'application/octet-stream',
          size: file.file_size || 0,
        } as Express.Multer.File;
        contentText = await this.extractTextFromUpload(stub);
      }

      if (!contentText) {
        throw new Error('تعذر استخراج نص من الملف');
      }

      await MilvusService.deleteScientificFileChunks(this.COLLECTION_NAME, fileId).catch(() => {});

      const chunks = chunkText(contentText, this.CHUNK_SIZE, this.CHUNK_OVERLAP);
      if (chunks.length) {
        const embeddings = await EmbeddingService.generateEmbeddings(chunks);
        const milvusData = chunks.map((chunk, index) => ({
          chunk_text: chunk.slice(0, 9900),
          vector: embeddings[index],
          subject_id: Number(file.subject_id),
          lesson_id: Number(file.lesson_id),
          owner_type: ownerTypeToInt(file.owner_type),
          owner_id: Number(file.owner_id),
          file_id: Number(file.id),
          chunk_index: index,
        }));
        await MilvusService.insertScientificChunks(this.COLLECTION_NAME, milvusData);
      }

      const updated = await ScientificSupportRepository.updateFileStatus(fileId, 'completed', {
        error: null,
        contentText,
      });
      await ScientificSupportRepository.finishJob(jobId, 'completed');
      return updated;
    } catch (err: any) {
      const message = err?.message || 'فشل معالجة الملف';
      logger.warn({ err: message, fileId }, '[ScientificSupport] processFile failed');
      const updated = await ScientificSupportRepository.updateFileStatus(fileId, 'failed', {
        error: message,
      });
      await ScientificSupportRepository.finishJob(jobId, 'failed', message);
      return updated;
    }
  }

  static async deleteFileAndVectors(fileId: number): Promise<ScientificKnowledgeFile | null> {
    const file = await ScientificSupportRepository.getFile(fileId);
    if (!file) return null;

    try {
      await MilvusService.deleteScientificFileChunks(this.COLLECTION_NAME, fileId);
    } catch (err: any) {
      logger.warn({ err: err?.message, fileId }, '[ScientificSupport] milvus delete failed');
    }

    const deleted = await ScientificSupportRepository.deleteFile(fileId);
    if (deleted?.file_path) {
      const abs = path.isAbsolute(deleted.file_path)
        ? deleted.file_path
        : path.join(process.cwd(), deleted.file_path);
      await fs.unlink(abs).catch(() => {});
    }
    return deleted;
  }
}
