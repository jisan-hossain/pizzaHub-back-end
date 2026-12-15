import { Router } from "express";
import { imageUpload, MAX_IMAGE_SIZE_BYTES } from "../middleware/upload.js";
import { ApiError, asyncHandler, ok } from "../lib/errors.js";

const router = Router();

/**
 * POST /api/upload/image
 * Multipart field name: "image"
 * Validates MIME type and size, uploads server-side to ImgBB, returns the URL.
 * Available for signup avatar uploads (before an account exists) and for
 * authenticated profile / menu item uploads. The ImgBB key never leaves server.
 */
router.post(
  "/image",
  imageUpload.single("image"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new ApiError(400, 'No image file provided. Send multipart/form-data with field "image".');
    }

    const apiKey = process.env.IMGBB_API_KEY;
    if (!apiKey) {
      throw new ApiError(500, "Image upload service is not configured. Missing IMGBB_API_KEY.");
    }

    const formData = new FormData();
    const blob = new Blob([req.file.buffer], { type: req.file.mimetype });
    formData.append("image", blob, req.file.originalname || "image");

    let response;
    try {
      response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        body: formData,
      });
    } catch (error) {
      throw new ApiError(502, "Could not reach the image hosting service. Please try again.");
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new ApiError(502, "Unexpected response from the image hosting service.");
    }

    if (!response.ok || !payload?.success || !payload?.data?.url) {
      const uploadMessage = payload?.error?.message || "Image upload failed.";
      throw new ApiError(502, `Image upload failed: ${uploadMessage}`);
    }

    const data = payload.data;
    return ok(
      res,
      {
        url: data.url,
        displayUrl: data.display_url || data.url,
        thumbUrl: data.thumb?.url || data.url,
        deleteUrl: data.delete_url || null,
        width: data.width || null,
        height: data.height || null,
        size: req.file.size,
        mimeType: req.file.mimetype,
        maxAllowedBytes: MAX_IMAGE_SIZE_BYTES,
      },
      201
    );
  })
);

export default router;
