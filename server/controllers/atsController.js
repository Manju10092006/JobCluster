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
async function extractResumeText(filePath, originalName) {
    const ext = path.extname(originalName).toLowerCase();
    
    console.log(`📄 Extracting text from: ${originalName} (${ext})`);
    
    try {
        switch (ext) {
            case '.pdf':
                const dataBuffer = fs.readFileSync(filePath);
                // PDF.js expects an offset-zero byte array, not a pooled Buffer slice.
                const data = await pdfParse(Uint8Array.from(dataBuffer));
                if (!data.text || data.text.trim().length < 20) {
                    throw new Error('PDF appears to be empty or image-only. Try uploading a text-based PDF.');
                }
                // pdf-parse inserts blank lines at page boundaries, not new sections.
                return cleanText(data.text.replace(/\n{2,}/g, '\n'));
            
            case '.docx':
            case '.doc':
                const result = await mammoth.extractRawText({ path: filePath });
                if (!result.value || result.value.trim().length < 20) {
                    throw new Error('Document appears to be empty or unreadable.');
                }
                // Mammoth inserts blank lines between Word paragraphs.
                return cleanText(result.value.replace(/\n{2,}/g, '\n'));
            
            case '.txt': {
                const txtContent = fs.readFileSync(filePath, 'utf-8');
                if (!txtContent || txtContent.trim().length < 20) {
                    throw new Error('Text file appears to be empty.');
                }
                return cleanText(txtContent);
            }
            
            case '.jpg':
            case '.jpeg':
            case '.png': {
                console.log('🔍 Running OCR on image...');
                const { data: { text: ocrText } } = await Tesseract.recognize(filePath, 'eng');
                if (!ocrText || ocrText.trim().length < 20) {
                    throw new Error('Could not extract readable text from image. Please ensure the image is clear and contains text.');
                }
                return cleanText(ocrText);
            }
            
            default:
                throw new Error(`Unsupported file type: ${ext}`);
        }
    } catch (error) {
        console.error(`❌ Text extraction error for ${ext}:`, error.message);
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
        
        console.log('\n' + '='.repeat(60));
        console.log('📄 LOCAL ATS ANALYSIS STARTED');
        console.log('='.repeat(60));
        console.log('File:', originalName);
        console.log('Size:', (req.file.size / 1024).toFixed(2), 'KB');
        console.log('='.repeat(60));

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
                console.log(`✅ Cache HIT for resume hash: ${hash.substring(0, 8)}...`);
                console.log('='.repeat(60) + '\n');
                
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
                        console.log(`✅ ResumeHistory saved for userId: ${userId} (from cache)`);
                    } catch (historyError) {
                        console.error('⚠️  Error saving ResumeHistory (cache hit):', historyError.message);
                    }
                }
                
                // Cleanup file since we're using cache
                if (filePath && fs.existsSync(filePath)) {
                    try {
                        fs.unlinkSync(filePath);
                        console.log('🗑️ Temp file cleaned up');
                    } catch (e) {
                        console.error('Cleanup error:', e.message);
                    }
                }
                
                return res.json({
                    success: true,
                    fromCache: true,
                    ...parsed
                });
            } catch (parseError) {
                console.error('⚠️  Error parsing cached data:', parseError.message);
                // Continue to analyze if cache parse fails
            }
        } else {
            console.log(`❌ Cache MISS for resume hash: ${hash.substring(0, 8)}...`);
        }

        // Step 1: Extract text from resume
        let resumeText;
        try {
            resumeText = await extractResumeText(filePath, originalName);
        } catch (extractError) {
            console.error('❌ Extraction failed:', extractError.message);
            return res.status(400).json({
                success: false,
                error: extractError.message || 'Could not extract text from the resume. Please upload a clearer file.'
            });
        }

        if (!resumeText || resumeText.length < 50) {
            return res.status(400).json({
        success: false,
                error: 'Resume appears to be empty or too short. Please upload a complete resume.'
            });
        }

        console.log('📝 Text extracted:', resumeText.length, 'characters');

        // Step 2: Analyze the resume
        const analysis = analyzeResumeText(resumeText);
        
        console.log('\n✅ ANALYSIS COMPLETE');
        console.log('Score:', analysis.score);
        console.log('Skills found:', analysis.skills.length);
        console.log('='.repeat(60) + '\n');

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
                await userResume.save();
                console.log(`✅ UserResume saved for userId: ${userId}`);
            } catch (saveError) {
                console.error('⚠️  Error saving UserResume:', saveError.message);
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
                await ResumeHistory.create(historyPayload);
                console.log(`✅ ResumeHistory saved for userId: ${userId}`);
            } catch (historyError) {
                console.error('⚠️  Error saving ResumeHistory:', historyError.message);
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
        console.error('❌ Analysis Error:', error);
        res.status(500).json({
            success: false,
            error: 'Resume analysis failed. Please try again.'
        });
    } finally {
        // Cleanup: Only delete file if user is NOT authenticated (anonymous uploads)
        // If user is authenticated, keep the file for UserResume record
        const userId = req.user?.id || req.user?.userId || req.userId;
        if (!userId && filePath && fs.existsSync(filePath)) {
            try {
                fs.unlinkSync(filePath);
                console.log('🗑️ Temp file cleaned up (anonymous upload)');
            } catch (e) {
                console.error('Cleanup error:', e.message);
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
        console.error('Error fetching last resume:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch last resume',
            message: error.message
        });
    }
};

// ============================================================
// EXPORT
// ============================================================
module.exports = { analyzeResume, getLastResume };

