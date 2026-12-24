/**
 * ATS Controller - Local Resume Analyzer
 * 
 * 100% LOCAL - No external AI APIs (Gemini, HuggingFace, OpenAI, Puter.js)
 * Uses rule-based scoring and keyword matching
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const Tesseract = require('tesseract.js');
const { redisGet, redisSet } = require('../middleware/redisSafe');
const UserResume = require('../models/UserResume');
const ResumeHistory = require('../models/ResumeHistory');

// ============================================================
// TEXT EXTRACTION HELPER
// ============================================================
class ResumeInputError extends Error {}

async function extractResumeText(filePath, originalName) {
    const ext = path.extname(originalName).toLowerCase();
    
    console.log('ATS extraction started');
    
    try {
        switch (ext) {
            case '.pdf':
                const dataBuffer = fs.readFileSync(filePath);
                // PDF.js expects an offset-zero byte array, not a pooled Buffer slice.
                const data = await pdfParse(Uint8Array.from(dataBuffer));
                if (!data.text || data.text.trim().length < 20) {
                    throw new ResumeInputError('PDF appears to be empty or image-only. Try uploading a text-based PDF.');
                }
                // pdf-parse inserts blank lines at page boundaries, not new sections.
                return cleanText(data.text.replace(/\n{2,}/g, '\n'));
            
            case '.docx':
            case '.doc':
                const result = await mammoth.extractRawText({ path: filePath });
                if (!result.value || result.value.trim().length < 20) {
                    throw new ResumeInputError('Document appears to be empty or unreadable.');
                }
                // Mammoth inserts blank lines between Word paragraphs.
                return cleanText(result.value.replace(/\n{2,}/g, '\n'));
            
            case '.txt': {
                const txtContent = fs.readFileSync(filePath, 'utf-8');
                if (!txtContent || txtContent.trim().length < 20) {
                    throw new ResumeInputError('Text file appears to be empty.');
                }
                return cleanText(txtContent);
            }
            
            case '.jpg':
            case '.jpeg':
            case '.png': {
                console.log('🔍 Running OCR on image...');
                const { data: { text: ocrText } } = await Tesseract.recognize(filePath, 'eng');
                if (!ocrText || ocrText.trim().length < 20) {
                    throw new ResumeInputError('Could not extract readable text from image. Please ensure the image is clear and contains text.');
                }
                return cleanText(ocrText);
            }
            
            default:
                throw new ResumeInputError('Unsupported file type.');
        }
    } catch (error) {
        console.error('ATS extraction failed');
        throw error;
    }
}

function cleanText(text) {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ============================================================
// TECHNICAL KEYWORDS DATABASE
// ============================================================
const { analyzeResumeText } = require('../services/resumeTextAnalysis');

// ============================================================
// MAIN ANALYSIS FUNCTION
// ============================================================
const analyzeResume = async (req, res) => {
  let filePath = null;
  // Retain originals once a database write might have committed. A rejected
  // database promise is not proof that no reference exists.
  let retentionPossible = false;
  
  try {
        // Check if file was uploaded
    if (!req.file) {
      return res.status(400).json({
        success: false,
                error: 'No resume file uploaded. Please select a file.'
      });
    }

    filePath = req.file.path;
        const originalName = req.file.originalname;
        
        console.log('ATS analysis started');

        // Compute MD5 hash of uploaded resume buffer for caching
        const fileBuffer = fs.readFileSync(filePath);
        const hash = crypto.createHash('md5').update(fileBuffer).digest('hex');
        // Older analysis results used different parsing rules.
        const cacheKey = `resume:score:v3:${hash}`;
        
        // Try to get from cache first
        const cachedData = await redisGet(cacheKey);
        if (cachedData) {
            try {
                const parsed = JSON.parse(cachedData);
                console.log('ATS cache hit');
                
                // IMPORTANT: Even on cache hit, save to ResumeHistory for authenticated users
                const userId = req.user?.id || req.user?.userId || req.userId;
                if (userId) {
                    try {
                        const historyPayload = {
                            userId: userId,
                            originalFilename: originalName,
                            storedFilepath: '',
                            analysisScore: parsed.score,
                            skills: parsed.skills || [],
                            summary: parsed.summary || '',
                            suggestions: parsed.suggestions || [],
                            strengths: parsed.strengths || [],
                            weaknesses: parsed.weaknesses || [],
                            experience: parsed.experience || '',
                            education: parsed.education || '',
                            fullJson: parsed
                        };
                        await ResumeHistory.create(historyPayload);
                        console.log('ATS cached history saved');
                    } catch (historyError) {
                        console.error('ATS cached history save failed');
                    }
                }
                
                // Cached history does not reference this upload; finally removes it.
                return res.json({
                    success: true,
                    fromCache: true,
                    ...parsed
                });
            } catch (parseError) {
                console.error('ATS cache read failed');
                // Continue to analyze if cache parse fails
            }
        } else {
            console.log('ATS cache miss');
        }

        // Step 1: Extract text from resume
        let resumeText;
        try {
            resumeText = await extractResumeText(filePath, originalName);
        } catch (extractError) {
            console.error('ATS analysis extraction failed');
            return res.status(400).json({
                success: false,
                error: extractError instanceof ResumeInputError ? extractError.message : 'Could not extract text from the resume. Please upload a clearer file.'
            });
        }

        if (!resumeText || resumeText.length < 50) {
            return res.status(400).json({
        success: false,
                error: 'Resume appears to be empty or too short. Please upload a complete resume.'
            });
        }

        console.log('ATS text extracted');

        // Step 2: Analyze the resume
        const analysis = analyzeResumeText(resumeText);
        
        console.log('ATS analysis complete');

        // Cache the results for 72 hours (259200 seconds)
        await redisSet(cacheKey, JSON.stringify(analysis), 259200);

        // Step 3: Save UserResume and ResumeHistory if user is authenticated
        const userId = req.user?.id || req.user?.userId || req.userId;
        if (userId) {
            try {
                // Don't delete the file, save it for the user
                const userResume = new UserResume({
                    userId,
                    fileName: originalName,
                    filePath: filePath, // Keep the file path
                    atsScore: analysis.score,
                    summary: analysis.summary || '',
                    skills: analysis.skills || [],
                    uploadedAt: new Date()
                });
                retentionPossible = true;
                await userResume.save();
                console.log('ATS last-resume saved');
            } catch (saveError) {
                console.error('ATS last-resume save failed');
                // Don't fail the request if saving UserResume fails
            }

            // Save to ResumeHistory for history tracking
            try {
                const historyPayload = {
                    userId: userId,
                    originalFilename: originalName,
                    storedFilepath: filePath ? path.basename(filePath) : '',
                    analysisScore: analysis.score,
                    skills: analysis.skills || [],
                    summary: analysis.summary || '',
                    suggestions: analysis.suggestions || [],
                    strengths: analysis.strengths || [],
                    weaknesses: analysis.weaknesses || [],
                    experience: analysis.experience || '',
                    education: analysis.education || '',
                    fullJson: analysis
                };
                retentionPossible = true;
                await ResumeHistory.create(historyPayload);
                console.log('ATS history saved');
            } catch (historyError) {
                console.error('ATS history save failed');
                // Don't fail the request if saving ResumeHistory fails
            }
        }

        // Step 4: Return results (but don't delete file if user is authenticated)
        res.json({
            success: true,
            fromCache: false,
            ...analysis
        });

    } catch (error) {
        console.error('ATS analysis failed');
        res.status(500).json({
            success: false,
            error: 'Resume analysis failed. Please try again.'
        });
    } finally {
        // No database operation referencing this original was attempted.
        // This includes anonymous uploads, authenticated extraction failures,
        // and cache hits (whose history records do not retain the file).
        if (!retentionPossible && filePath) {
            try {
                fs.unlinkSync(filePath);
            } catch (error) {
                if (error.code !== 'ENOENT') console.error('ATS temporary file cleanup failed');
            }
        }
    }
};

// ============================================================
// LOCAL ANALYSIS LOGIC (NO AI)
// ============================================================
// ============================================================
// GET LAST RESUME FOR USER
// ============================================================
const getLastResume = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?.userId || req.userId;
        
        if (!userId) {
            return res.status(401).json({
                success: false,
                error: 'User ID not found in token'
            });
        }

        const lastResume = await UserResume.findOne({ userId })
            .sort({ uploadedAt: -1 })
            .select('fileName uploadedAt atsScore');

        if (!lastResume) {
            return res.json({
                success: true,
                resume: null
            });
        }

        res.json({
            success: true,
            resume: {
                fileName: lastResume.fileName,
                uploadedAt: lastResume.uploadedAt,
                atsScore: lastResume.atsScore
            }
        });

    } catch (error) {
        console.error('ATS last-resume read failed');
        res.status(500).json({
            success: false,
            error: 'Failed to fetch last resume'
        });
    }
};

// ============================================================
// EXPORT
// ============================================================
module.exports = { analyzeResume, getLastResume };

