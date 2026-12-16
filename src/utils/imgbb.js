
const uploadImageToImgBB = async (file) => {
  const apiKey = process.env.IMGBB_API_KEY;

  if (!apiKey) {
    throw new Error("IMGBB_API_KEY is missing from environment variables.");
  }

  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw new Error("A valid image file is required.");
  }

  const formData = new FormData();

  formData.append(
    "image",
    new Blob([file.buffer], {
      type: file.mimetype,
    }),
    file.originalname || "menu-image"
  );

  const uploadUrl = new URL("https://api.imgbb.com/1/upload");
  uploadUrl.searchParams.set("key", apiKey);

  let response;

  try {
    response = await fetch(uploadUrl, {
      method: "POST",
      body: formData,
    });
  } catch {
    throw new Error("Could not connect to ImgBB.");
  }

  const result = await response.json();

  if (!response.ok || result.success !== true || !result.data?.url) {
    throw new Error(
      result.error?.message || "ImgBB image upload failed."
    );
  }

  return {
    imageUrl: result.data.url,
    deleteUrl: result.data.delete_url || null,
  };
};

module.exports = { uploadImageToImgBB };
