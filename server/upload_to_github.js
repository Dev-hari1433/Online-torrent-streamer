const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

const IGNORED_DIRS = ['node_modules', 'dist', 'cache', '.git'];
const IGNORED_FILES = ['.env', 'test_ffmpeg.js', 'test_ffmpeg_stream.js', 'check_api.js', 'check_transcode.js'];

// Helper to scan directory recursively
function getFilesList(dir, fileList = []) {
  const files = fs.readdirSync(dir);
  
  files.forEach((file) => {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    
    if (stat.isDirectory()) {
      if (!IGNORED_DIRS.includes(file)) {
        getFilesList(filePath, fileList);
      }
    } else {
      if (!IGNORED_FILES.includes(file)) {
        fileList.push(filePath);
      }
    }
  });
  
  return fileList;
}

// Helper to make HTTPS request to GitHub
function uploadFileToGithub(token, owner, repo, localFilePath, relativePath) {
  return new Promise((resolve, reject) => {
    const fileContent = fs.readFileSync(localFilePath);
    const base64Content = fileContent.toString('base64');
    
    const payload = JSON.stringify({
      message: `Upload ${relativePath}`,
      content: base64Content,
      branch: 'main'
    });
    
    const options = {
      hostname: 'api.github.com',
      port: 443,
      path: `/repos/${owner}/${repo}/contents/${relativePath.replace(/\\/g, '/')}`,
      method: 'PUT',
      headers: {
        'User-Agent': 'node-uploader',
        'Authorization': `token ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => body += chunk);
      res.on('end', () => {
        if (res.statusCode === 200 || res.statusCode === 201) {
          resolve();
        } else {
          reject(new Error(`Status ${res.statusCode}: ${body}`));
        }
      });
    });
    
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

// Main execution flow
rl.question('Enter your GitHub Personal Access Token (PAT): ', (token) => {
  rl.question('Enter your GitHub Username: ', (username) => {
    rl.question('Enter your GitHub Repository name (e.g. torrent-streamer): ', async (repo) => {
      const projectRoot = path.resolve(__dirname, '..');
      console.log('\nScanning project directory:', projectRoot);
      
      const allFiles = getFilesList(projectRoot);
      const filesToUpload = allFiles.map(file => ({
        localPath: file,
        relativePath: path.relative(projectRoot, file)
      })).filter(f => f.relativePath !== '.gitignore'); // ignore root gitignore
      
      // Let's add standard gitignore if it doesn't exist on git
      console.log(`Discovered ${filesToUpload.length} files to upload.`);
      
      let successCount = 0;
      for (let i = 0; i < filesToUpload.length; i++) {
        const file = filesToUpload[i];
        console.log(`[${i + 1}/${filesToUpload.length}] Uploading: ${file.relativePath}...`);
        
        try {
          await uploadFileToGithub(token.trim(), username.trim(), repo.trim(), file.localPath, file.relativePath);
          successCount++;
        } catch (err) {
          console.error(`❌ Failed to upload ${file.relativePath}:`, err.message);
        }
      }
      
      console.log(`\n🎉 Upload completed. Successfully uploaded ${successCount}/${filesToUpload.length} files.`);
      rl.close();
      process.exit(0);
    });
  });
});
