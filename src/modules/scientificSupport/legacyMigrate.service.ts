import pool from '../../db/pool';
import { logger } from '../../utils';
import { ScientificSupportRepository } from './repository';
import { ScientificKnowledgeProcessingService } from './knowledgeProcessing.service';

export class ScientificLegacyMigrateService {
  /**
   * Migrate unscoped course_content_files for teachers who have exactly one assigned subject.
   */
  static async migrateEligibleTeacherFiles(): Promise<{
    migrated: number;
    skipped: number;
    details: Array<{ fileId: number; status: string; reason?: string }>;
  }> {
    const files = await pool.query<{
      id: number;
      teacher_id: number;
      file_name: string;
      file_path: string;
      file_size: number | null;
      file_type: string | null;
      content_text: string | null;
    }>(
      `SELECT id, teacher_id, file_name, file_path, file_size, file_type, content_text
       FROM course_content_files
       WHERE migrated_to_file_id IS NULL
       ORDER BY id ASC`,
    );

    let migrated = 0;
    let skipped = 0;
    const details: Array<{ fileId: number; status: string; reason?: string }> = [];

    for (const file of files.rows) {
      const subjectIds = await ScientificSupportRepository.listTeacherSubjectIds(
        Number(file.teacher_id),
      );
      if (subjectIds.length !== 1) {
        skipped += 1;
        details.push({
          fileId: file.id,
          status: 'skipped',
          reason:
            subjectIds.length === 0
              ? 'teacher_has_no_subjects'
              : 'teacher_has_multiple_subjects',
        });
        continue;
      }

      const subjectId = subjectIds[0];
      try {
        const lesson = await ScientificSupportRepository.findOrCreateLegacyLesson(subjectId);
        const created = await ScientificSupportRepository.createFile({
          subject_id: subjectId,
          lesson_id: lesson.id,
          owner_type: 'teacher',
          owner_id: Number(file.teacher_id),
          tenant_teacher_id: Number(file.teacher_id),
          file_name: file.file_name,
          file_path: file.file_path,
          file_size: file.file_size,
          file_type: file.file_type,
          content_text: file.content_text,
          processing_status: 'pending',
        });

        await pool.query(
          `UPDATE course_content_files SET migrated_to_file_id = $2 WHERE id = $1`,
          [file.id, created.id],
        );

        ScientificKnowledgeProcessingService.enqueueProcess(created.id);
        migrated += 1;
        details.push({ fileId: file.id, status: 'migrated' });
      } catch (err: any) {
        skipped += 1;
        details.push({
          fileId: file.id,
          status: 'error',
          reason: err?.message || 'migrate_failed',
        });
        logger.warn(
          { err: err?.message, fileId: file.id },
          '[ScientificSupport] legacy migrate failed for file',
        );
      }
    }

    return { migrated, skipped, details };
  }
}
