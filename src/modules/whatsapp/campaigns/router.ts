import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { asyncWrapper, HttpError } from '../../../utils';
import { CAMPAIGN_LIMITS } from './constants';
import { CampaignService } from './service';

/** Mounted under /api/whatsapp, which already requires an admin on the default tenant. */
export const campaignRouter = Router();

campaignRouter.use((req, _res, next) => {
  if (req.user?.role !== 'admin') {
    next(new HttpError(403, 'إدارة الحملات متاحة لمسؤولي المنصة فقط'));
    return;
  }
  next();
});

function upload(maxBytes: number): RequestHandler {
  const handler = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1 },
  }).single('file');
  return (req, res, next) =>
    handler(req, res, (err: unknown) => {
      if (!err) return next();
      const tooBig = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
      next(
        new HttpError(
          400,
          tooBig
            ? `حجم الملف أكبر من ${Math.round(maxBytes / 1048576)} ميجابايت`
            : 'تعذّر رفع الملف',
        ),
      );
    });
}

const excelUpload = upload(CAMPAIGN_LIMITS.maxExcelBytes);
const imageUpload = upload(CAMPAIGN_LIMITS.maxImageBytes);

function idOf(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    throw new HttpError(400, 'معرف الحملة غير صحيح');
  }
  return id;
}
const userOf = (req: Request) => (req.user?.id ? Number(req.user.id) : null);

const json = (fn: (req: Request) => Promise<unknown>, status = 200) =>
  asyncWrapper(async (req, res) => {
    res.status(status).json({ success: true, data: await fn(req) });
  });

function sendXlsx(res: Response, name: string, file: Buffer) {
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(file);
}

campaignRouter.get(
  '/options',
  json(() => CampaignService.options()),
);
campaignRouter.get('/template', (_req, res) =>
  sendXlsx(res, 'campaign-template.xlsx', CampaignService.template()),
);
campaignRouter.post(
  '/import/preview',
  excelUpload,
  json((req) => CampaignService.previewImport(req.file, req.body || {})),
);
campaignRouter.get(
  '/opt-outs',
  json((req) => CampaignService.listOptOuts(req.query)),
);
campaignRouter.post(
  '/opt-outs',
  json((req) => CampaignService.addOptOut(req.body), 201),
);
campaignRouter.delete(
  '/opt-outs/:phone',
  json((req) => CampaignService.removeOptOut(req.params.phone)),
);

campaignRouter.get(
  '/',
  json((req) => CampaignService.list(req.query)),
);
campaignRouter.post(
  '/',
  json((req) => CampaignService.create(req.body, userOf(req)), 201),
);
campaignRouter.get(
  '/:id',
  json((req) => CampaignService.get(idOf(req))),
);
campaignRouter.patch(
  '/:id',
  json((req) => CampaignService.update(idOf(req), req.body)),
);
campaignRouter.delete(
  '/:id',
  json((req) => CampaignService.remove(idOf(req))),
);

campaignRouter.get(
  '/:id/recipients',
  json((req) => CampaignService.recipients(idOf(req), req.query)),
);
campaignRouter.post(
  '/:id/recipients',
  excelUpload,
  json((req) => CampaignService.importRecipients(idOf(req), req.file, req.body || {})),
);
campaignRouter.post(
  '/:id/image',
  imageUpload,
  json((req) => CampaignService.setImage(idOf(req), req.file)),
);
campaignRouter.delete(
  '/:id/image',
  json((req) => CampaignService.clearImage(idOf(req))),
);

campaignRouter.post(
  '/:id/start',
  json((req) => CampaignService.start(idOf(req), req.body, userOf(req))),
);
campaignRouter.post(
  '/:id/pause',
  json((req) => CampaignService.pause(idOf(req), userOf(req))),
);
campaignRouter.post(
  '/:id/resume',
  json((req) => CampaignService.resume(idOf(req), userOf(req))),
);
campaignRouter.post(
  '/:id/cancel',
  json((req) => CampaignService.cancel(idOf(req), userOf(req))),
);

campaignRouter.get(
  '/:id/events',
  json((req) => CampaignService.events(idOf(req))),
);
campaignRouter.get(
  '/:id/export',
  asyncWrapper(async (req, res) => {
    const id = idOf(req);
    sendXlsx(res, `campaign-${id}-report.xlsx`, await CampaignService.exportReport(id));
  }),
);
