import { buildTvBankFromAssessmentSet } from "@education-software/curriculum-planner";
import { compressWebp, isWebp, MAX_WEBP_BYTES, resolveFfmpegBinary } from "../atoms/media-ffmpeg.js";
import { packPracticeBankZip, verifyPracticeBankZip } from "../atoms/bank-packer.js";
export function adaptAssessmentSetToTvBank(options) {
    let ffmpeg;
    const { bankData, mediaFiles, skippedItemIds } = buildTvBankFromAssessmentSet({
        ...options,
        transformImage(source, bytes) {
            if (!isWebp(bytes) || bytes.length > MAX_WEBP_BYTES) {
                ffmpeg ??= resolveFfmpegBinary();
                if (!ffmpeg)
                    throw new Error("ffmpeg is required to convert practice bank images to WebP");
                bytes = compressWebp(ffmpeg, source);
            }
            return { bytes, ext: ".webp" };
        },
    });
    if (!bankData)
        throw new Error("No living-room TV compatible questions found in AssessmentSet");
    const { zipBytes, qa } = packPracticeBankZip({ bankData, mediaFiles });
    const verified = verifyPracticeBankZip(zipBytes);
    if (!verified.ok) {
        throw new Error(`TV bank ZIP verification failed:\n${verified.errors.join("\n")}`);
    }
    return { bankData, mediaFiles, zipBytes, qa, skippedItemIds };
}
