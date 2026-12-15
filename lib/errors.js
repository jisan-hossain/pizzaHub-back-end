import multer from "multer";

export class ApiError extends Error {
  constructor(statusCode, message, details) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function ok(res, data, statusCode = 200) {
  return res.status(statusCode).json({ success: true, data });
}

export function asyncHandler(handler) {
  return function wrapped(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function notFoundHandler(req, res, next) {
  next(new ApiError(404, `Route not found: ${req.method} ${req.originalUrl}`));
}

export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Image is too large. Maximum allowed size is 5MB."
        : `Upload error: ${err.message}`;
    return res.status(400).json({ success: false, message });
  }

  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return res.status(400).json({ success: false, message: "Invalid JSON request body." });
  }

  if (err?.code === 11000) {
    return res.status(409).json({
      success: false,
      message: "A duplicate record already exists.",
    });
  }

  if (err instanceof ApiError) {
    const body = { success: false, message: err.message };
    if (err.details) body.details = err.details;
    return res.status(err.statusCode).json(body);
  }

  if (err?.message === "Not allowed by CORS") {
    return res.status(403).json({ success: false, message: "CORS origin not allowed." });
  }

  console.error("Unhandled API error:", err);
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const message =
    process.env.NODE_ENV === "production" ? "Internal server error." : err?.message || "Internal server error.";
  return res.status(status).json({ success: false, message });
}
